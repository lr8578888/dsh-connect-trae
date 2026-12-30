/**
 * DSH LlmAdapter —— TRAE CN 反代（v5/generate）。
 *
 * 纯 JS 结构化实现，不 import 基类；无任何第三方插件依赖。
 */

import { fetchCatalog, formatRateLabel } from './catalog.js'
import { toOpenAiMessages, repairToolPairing } from './messages.js'
import {
  agentTypeFor,
  buildV5Body,
  buildV5ContinueBody,
  iterV5Sse,
  MODE_TYPE_MAX,
  normalizeEffort,
  rememberAgentType,
  ToolCallAccum,
  toolSearchNamesFromCall,
  toolSearchResultText,
  translateV5Event,
  TRAE_HOST,
  TRAE_V5_PATH,
  unwrapDeferCall,
  v5Headers,
  V5StreamState,
} from './v5.js'
import { uuid4 } from './crypto.js'

export const ROUTE_MAIN = 'trae-cn'
export const ROUTE_LABEL = 'Tree反代'

const CATALOG_TTL_MS = 60 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000
const AUTH_COOLDOWN_MS = 60 * 60 * 1000
const MAX_DISCOVERY_ROUNDS = 10

export const FALLBACK_MODELS = {
  'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash', configName: 'deepseek-v4.1-flash', displayName: 'DeepSeek-V4.1-Flash', contextWindow: 350000, maxWindow: 1000000, maxMode: true, multimodal: true, rate: 0.06 },
  'kimi-k3': { id: 'kimi-k3', configName: 'kimi-k3', displayName: 'Kimi-K3', contextWindow: 350000, maxWindow: 1000000, maxMode: true, multimodal: true, rate: 1.83 },
  'glm-5.4': { id: 'glm-5.4', configName: 'glm-5.4', displayName: 'GLM-5.4', contextWindow: 350000, maxWindow: 1000000, maxMode: true, multimodal: true, rate: 0.78 },
  'doubao-seed-2.2-turbo': { id: 'doubao-seed-2.2-turbo', configName: 'doubao-seed-2.2-turbo', displayName: 'Seed-2.2-Turbo', contextWindow: 256000, maxWindow: 256000, maxMode: false, multimodal: true, rate: 0.05 },
  'doubao-seed-code': { id: 'doubao-seed-code', configName: 'Doubao-Seed-Code', displayName: 'Seed-Code', contextWindow: 256000, maxWindow: 256000, maxMode: false, multimodal: true, rate: 0.03 },
}

export class TraeAdapter {
  constructor({ store, accounts, logger = console, fetcher = fetch }) {
    this.store = store
    this.accounts = accounts
    this.logger = logger
    this.fetcher = fetcher
    this.catalogPromise = null
  }

  // ── provider info ────────────────────────────────────────────────────

  providerInfo(provider) {
    return { id: provider, name: ROUTE_LABEL }
  }

  providerRetryPolicy() {
    return Object.freeze({ mode: 'normal', maxRetries: 1, retryableCodes: ['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT'], initialDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0.2 })
  }

  // ── 模型目录 ──────────────────────────────────────────────────────────

  modelCatalog() {
    const stored = this.store.models()
    if (stored && Object.keys(stored).length > 0) return stored
    return FALLBACK_MODELS
  }

  async ensureCatalog({ force = false } = {}) {
    const { catalogUpdatedAt } = this.store.state
    if (!force && catalogUpdatedAt && Date.now() - catalogUpdatedAt < CATALOG_TTL_MS) return
    if (this.catalogPromise) return this.catalogPromise
    this.catalogPromise = (async () => {
      const account = this.accounts.candidates()[0]
      if (!account) return
      try {
        const credential = await this.accounts.resolveCredential(account)
        const models = await fetchCatalog(credential, { fetcher: this.fetcher })
        if (Object.keys(models).length > 0) {
          this.store.setModels(models)
        }
      } catch (error) {
        this.logger.warn?.('dsh-trae: catalog fetch failed', error)
      }
    })().finally(() => { this.catalogPromise = null })
    return this.catalogPromise
  }

  async listModels(provider) {
    await this.ensureCatalog()
    const catalog = this.modelCatalog()
    return Object.values(catalog).map(model => ({
      provider,
      id: model.id,
      name: model.displayName || model.id,
      description: `Tree反代 · ${model.displayName || model.id}${formatRateLabel(model) ? ` · 积分 ${formatRateLabel(model)}` : ''}`,
      inputModalities: model.multimodal ? ['text', 'image'] : ['text'],
    }))
  }

  resolveModelInfo(provider, modelId) {
    const catalog = this.modelCatalog()
    const entry = catalog[modelId] ?? catalog[String(modelId).toLowerCase()] ?? FALLBACK_MODELS[modelId]
    if (!entry) {
      return { provider, id: modelId, name: modelId, context: { contextWindow: 128000 }, defaultMaxTokens: 8192 }
    }
    const useMax = this.store.state.settings?.maxMode === true && entry.maxMode === true
    const contextWindow = useMax ? (entry.maxWindow || entry.contextWindow || 128000) : (entry.contextWindow || 128000)
    return {
      provider,
      id: entry.id,
      name: entry.displayName || entry.id,
      inputModalities: entry.multimodal ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens: 32000,
    }
  }

  async resolveModel(provider, modelId) {
    return this.resolveModelInfo(provider, modelId)
  }

  async prepareCall(provider, modelId) {
    const model = this.resolveModelInfo(provider, modelId)
    return {
      model,
      stream: options => this.stream({ ...options, provider, model: modelId }),
    }
  }

  // ── 流式调用 ──────────────────────────────────────────────────────────

  async *stream(options) {
    const { model, messages = [], tools, signal, reasoningEffort, system } = options
    const catalog = this.modelCatalog()
    const entry = catalog[model] ?? catalog[String(model).toLowerCase()] ?? FALLBACK_MODELS[model] ?? { id: model, configName: model, displayName: model }

    const openAiMessages = repairToolPairing(toOpenAiMessages(messages))
    if (typeof system === 'string' && system.trim() !== '' && !openAiMessages.some(m => m.role === 'system')) {
      openAiMessages.unshift({ role: 'system', content: system })
    }
    if (openAiMessages.length === 0) throw new Error('dsh-trae: 消息为空')

    const maxAttempts = Math.max(1, Number(this.store.state.settings?.maxAccountAttempts) || 3)
    const tried = new Set()
    let lastError = null

    const rotateEveryTurn = this.store.state.settings?.rotateEveryTurn !== false

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const account = this.pickAccount(tried, { rotateEveryTurn, firstAttempt: attempt === 0 })
      if (!account) break
      tried.add(account.id)
      if (rotateEveryTurn && attempt === 0) this.accounts.advanceCursor(account)

      let credential
      try {
        credential = await this.accounts.resolveCredential(account)
      } catch (error) {
        this.accounts.markFailure(account, { error: String(error?.message ?? error) })
        lastError = error
        continue
      }

      const modelKey = entry.configName ?? entry.id ?? model
      const displayName = entry.displayName ?? entry.id ?? model
      const effort = normalizeEffort(reasoningEffort)
      const preferredAgent = this.store.state.settings?.defaultAgentType
      let agentType = preferredAgent === 'solo_agent_lite' || preferredAgent === 'solo_agent_remote'
        ? preferredAgent
        : agentTypeFor(modelKey, account.agentType || undefined)
      let modeType = this.store.state.settings?.maxMode === true && entry.maxMode === true ? MODE_TYPE_MAX : undefined

      // 参数自愈: 400 去 mode_type → 再 lite→remote；500 也尝试 lite→remote。
      for (let heal = 0; heal < 3; heal += 1) {
        const { body, fullToOrig, toolInfo } = buildV5Body({ messages: openAiMessages, modelKey, displayName, tools, agentType, modeType, effort })

        let response
        try {
          response = await this.fetcher(`${TRAE_HOST}${TRAE_V5_PATH}`, {
            method: 'POST',
            headers: v5Headers(credential, { stream: true, requestId: uuid4() }),
            body: JSON.stringify(body),
            signal,
          })
        } catch (error) {
          if (signal?.aborted) throw error
          lastError = new Error(`dsh-trae: 网络错误 ${error?.message ?? error}`)
          break // 换号
        }

        if (!response.ok) {
          const text = await response.text().catch(() => '')
          const status = response.status
          const parsed = safeJson(text)
          const code = Number(parsed?.code ?? parsed?.Code ?? 0)
          const message = String(parsed?.message ?? parsed?.Message ?? text ?? '').slice(0, 300)

          if (code === 4011 && agentType === 'solo_agent_lite' && heal < 2) {
            agentType = 'solo_agent_remote'
            rememberAgentType(modelKey, agentType)
            account.agentType = agentType
            this.store.save()
            continue
          }
          if (status === 401 || status === 403) {
            if (code === 4011) {
              this.accounts.markFailure(account, { cooldownMs: RATE_LIMIT_COOLDOWN_MS, error: `HTTP ${status}/${code} ${message}` })
              lastError = new Error(`dsh-trae: 账号被限流 (${status}/${code}) ${message}`)
              break
            }
            this.accounts.markFailure(account, { cooldownMs: AUTH_COOLDOWN_MS, error: `HTTP ${status} ${message}` })
            lastError = new Error(`dsh-trae: 账号鉴权失败 (${status}) ${message}`)
            break
          }
          if (status === 429 || code === 4011) {
            this.accounts.markFailure(account, { cooldownMs: RATE_LIMIT_COOLDOWN_MS, error: `HTTP ${status}/${code} ${message}` })
            lastError = new Error(`dsh-trae: 账号被限流 (${status}/${code}) ${message}`)
            break
          }
          if ((status === 400 || status === 500) && heal < 2) {
            if (modeType !== undefined) { modeType = undefined; continue }
            if (agentType === 'solo_agent_lite') {
              agentType = 'solo_agent_remote'
              rememberAgentType(modelKey, agentType)
              account.agentType = agentType
              this.store.save()
              continue
            }
          }
          throw new Error(`dsh-trae: 上游 HTTP ${status} ${message}`)
        }

        // SSE 处理（含 ToolSearch 发现轮续轮）
        if (!response.body) throw new Error('dsh-trae: 上游未返回流')

        const state = new V5StreamState()
        let sawOutput = false
        let rotated = false
        let broken = false
        let contextId = ''
        let historyIds = []
        let conversationId = ''
        let agentRunId = ''
        let sessionId = ''
        let round = 0

        try {
          while (true) {
            const accum = new ToolCallAccum(fullToOrig)
            state.beginRound()
            let roundError = null

            for await (const frame of iterV5Sse(response.body)) {
              const translated = translateV5Event(frame, accum)
              if (!translated) continue
              if (translated.event === 'meta') {
                const meta = translated.data ?? {}
                if (meta.contextId) contextId = meta.contextId
                if (meta.historyId) historyIds.push(String(meta.historyId))
                if (meta.conversationId) conversationId = String(meta.conversationId)
                if (meta.agentRunId) agentRunId = String(meta.agentRunId)
                if (meta.sessionId) sessionId = String(meta.sessionId)
                continue
              }
              if (translated.event === 'error') {
                const code = Number(translated.data?.code ?? 0)
                const message = String(translated.data?.message ?? '')
                if (code === 4011 && !/u002/i.test(message)) {
                  this.accounts.markFailure(account, { cooldownMs: RATE_LIMIT_COOLDOWN_MS, error: `4011 ${message}` })
                  lastError = new Error(`dsh-trae: 账号被限流 4011 ${message}`)
                  if (sawOutput) throw lastError
                  rotated = true
                  break
                }
                if (code === 401 || code === 403) {
                  this.accounts.markFailure(account, { cooldownMs: AUTH_COOLDOWN_MS, error: `${code} ${message}` })
                  lastError = new Error(`dsh-trae: 账号鉴权失败 ${code} ${message}`)
                  if (sawOutput) throw lastError
                  rotated = true
                  break
                }
                throw new Error(`dsh-trae: 上游错误 ${code} ${message.slice(0, 300)}`)
              }
              for (const chunk of state.feed(translated.event, translated.data)) {
                if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') sawOutput = true
                yield chunk
              }
            }

            if (rotated) break

            const calls = accum.calls()
            const searches = calls.filter(call => call.name === 'ToolSearch')
            const defers = calls.filter(call => call.name === 'DeferExecuteTool')
            const direct = calls.filter(call => call.name !== 'ToolSearch' && call.name !== 'DeferExecuteTool')

            // 只调了 ToolSearch：把发现的工具说明回给上游，续轮让它改调真实工具。
            if (searches.length > 0 && defers.length === 0 && direct.length === 0) {
              round += 1
              if (round >= MAX_DISCOVERY_ROUNDS) {
                throw new Error('dsh-trae: 模型反复调用 ToolSearch 却未调用真实工具（已达续轮上限）')
              }
              const results = searches.map(call => ({
                tool_call_id: call.id,
                tool_name: 'ToolSearch',
                status: 'success',
                content: toolSearchResultText(toolSearchNamesFromCall(call), toolInfo),
                is_truncated: false,
              }))
              const contBody = buildV5ContinueBody({ contextId, historyIds, conversationId, agentRunId, turn: body.turn, toolResults: results })
              let contResponse
              try {
                contResponse = await this.fetcher(`${TRAE_HOST}${TRAE_V5_PATH}`, {
                  method: 'POST',
                  headers: v5Headers(credential, { stream: true, requestId: uuid4() }),
                  body: JSON.stringify(contBody),
                  signal,
                })
              } catch (error) {
                if (signal?.aborted) throw error
                throw new Error(`dsh-trae: 续轮网络错误 ${error?.message ?? error}`)
              }
              if (!contResponse.ok) {
                const text = await contResponse.text().catch(() => '')
                throw new Error(`dsh-trae: 续轮 HTTP ${contResponse.status} ${text.slice(0, 300)}`)
              }
              if (!contResponse.body) throw new Error('dsh-trae: 续轮未返回流')
              response = contResponse
              continue
            }

            // 最终工具调用：DeferExecuteTool 解包成真实工具调用，ToolSearch 丢弃。
            const finalCalls = []
            for (const call of calls) {
              if (call.name === 'DeferExecuteTool') {
                const unwrapped = unwrapDeferCall(call, fullToOrig)
                if (unwrapped) finalCalls.push({ id: call.id || unwrapped.id, name: unwrapped.name, arguments: unwrapped.arguments })
              } else if (call.name === 'ToolSearch') {
                continue
              } else {
                finalCalls.push({ id: call.id, name: call.name, arguments: call.arguments })
              }
            }
            if (finalCalls.length > 0) {
              for (const chunk of state.setToolCalls(finalCalls)) {
                sawOutput = true
                yield chunk
              }
            }
            break
          }
        } catch (error) {
          if (signal?.aborted) throw error
          if (!sawOutput) { lastError = new Error(`dsh-trae: 流中断 ${error?.message ?? error}`); break }
          broken = true
        }

        if (rotated) break // 换号（此时还没输出）
        if (!sawOutput && !broken) {
          // 空流: 换号重试
          lastError = new Error('dsh-trae: 上游返回空流')
          break
        }

        this.accounts.markUsed(account)
        account.lastError = ''
        account.cooldownUntil = 0
        this.store.save()

        for (const chunk of state.finish(broken ? { broken: true, failure: { code: 'SERVER', message: 'stream interrupted' } } : {})) yield chunk
        return
      }
    }

    if (rotateEveryTurn && tried.size > 0) {
      const last = this.store.getAccount([...tried].at(-1))
      if (last) this.accounts.advanceCursor(last)
    }
    throw lastError ?? new Error('dsh-trae: 没有可用账号（请先在设置中添加 TRAE 账号）')
  }

  pickAccount(tried, { rotateEveryTurn = false, firstAttempt = false } = {}) {
    if (rotateEveryTurn && firstAttempt) {
      const ordered = this.accounts.roundRobin(tried)
      if (ordered.length > 0) return ordered[0]
      const fallback = this.store.internalAccounts().find(account => account.enabled !== false && !tried.has(account.id))
      return fallback ?? undefined
    }
    const candidates = this.accounts.candidates(tried)
    if (candidates.length > 0) return candidates[0]
    const fallback = this.store.internalAccounts().filter(account => account.enabled !== false && !tried.has(account.id))
    return fallback[0]
  }
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return undefined }
}
