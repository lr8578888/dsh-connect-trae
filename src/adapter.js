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
  buildV5FollowUpBody,
  iterV5Sse,
  MODE_TYPE_MAX,
  normalizeEffort,
  rememberAgentType,
  textOfContent,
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
import { sha256Hex, uuid4 } from './crypto.js'
import { TraeV5Sessions } from './sessions.js'

export const ROUTE_MAIN = 'trae-cn'
export const ROUTE_LABEL = 'Tree反代'

const CATALOG_TTL_MS = 60 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000
const AUTH_COOLDOWN_MS = 60 * 60 * 1000
const MAX_DISCOVERY_ROUNDS = 10
const MAX_EMPTY_CONTINUATIONS = 2
const CONTINUE_TEXT = 'Continue the task from where you left off. If work remains, call the next tool now; do not stop until the task is complete.'

export const FALLBACK_MODELS = {
  'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash', configName: 'deepseek-v4.1-flash', displayName: 'DeepSeek-V4.1-Flash', contextWindow: 350000, maxWindow: 1000000, maxMode: true, multimodal: true, rate: 0.06 },
  'kimi-k3': { id: 'kimi-k3', configName: 'kimi-k3', displayName: 'Kimi-K3', contextWindow: 350000, maxWindow: 1000000, maxMode: true, multimodal: true, rate: 1.83 },
  'glm-5.4': { id: 'glm-5.4', configName: 'glm-5.4', displayName: 'GLM-5.4', contextWindow: 350000, maxWindow: 1000000, maxMode: true, multimodal: true, rate: 0.78 },
  'doubao-seed-2.2-turbo': { id: 'doubao-seed-2.2-turbo', configName: 'doubao-seed-2.2-turbo', displayName: 'Seed-2.2-Turbo', contextWindow: 256000, maxWindow: 256000, maxMode: false, multimodal: true, rate: 0.05 },
  'doubao-seed-code': { id: 'doubao-seed-code', configName: 'Doubao-Seed-Code', displayName: 'Seed-Code', contextWindow: 256000, maxWindow: 256000, maxMode: false, multimodal: true, rate: 0.03 },
}

export class TraeAdapter {
  constructor({ store, accounts, logger = console, fetcher = fetch, sessions } = {}) {
    this.store = store
    this.accounts = accounts
    this.logger = logger
    this.fetcher = fetcher
    this.catalogPromise = null
    this.sessions = sessions ?? new TraeV5Sessions()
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
    const { model, messages = [], tools, signal, reasoningEffort, system, sessionId, purpose } = options
    const catalog = this.modelCatalog()
    const entry = catalog[model] ?? catalog[String(model).toLowerCase()] ?? FALLBACK_MODELS[model] ?? { id: model, configName: model, displayName: model }
    const modelKey = entry.configName ?? entry.id ?? model
    const displayName = entry.displayName ?? entry.id ?? model

    const openAiMessages = repairToolPairing(toOpenAiMessages(messages))
    if (typeof system === 'string' && system.trim() !== '' && !openAiMessages.some(m => m.role === 'system')) {
      openAiMessages.unshift({ role: 'system', content: system })
    }
    if (openAiMessages.length === 0) throw new Error('dsh-trae: 消息为空')

    // 原生上下文续轮：同一 DSH session + 模型 + 工具集，沿用 v5 的 context_id/history_id_list。
    const sessionKey = sessionId && !purpose ? `${sessionId}:${modelKey}` : ''
    const toolSignature = sha256Hex(JSON.stringify(tools ?? []))
    const cached = sessionKey ? this.sessions.get(sessionKey) : undefined
    const usableCache = cached && cached.toolSignature === toolSignature ? cached : undefined
    const { trailingTools, lastTurn, userCount } = analyzeTurns(openAiMessages)

    const maxAttempts = Math.max(1, Number(this.store.state.settings?.maxAccountAttempts) || 3)
    const tried = new Set()
    let lastError = null
    const rotateEveryTurn = this.store.state.settings?.rotateEveryTurn !== false
    const isContinuation = Boolean(usableCache)
    let useCache = Boolean(usableCache)
    let cacheInvalidated = false

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let account
      if (attempt === 0 && useCache && usableCache?.accountId) {
        const owner = this.store.getAccount(usableCache.accountId)
        if (owner && owner.enabled !== false && (owner.cooldownUntil ?? 0) <= Date.now()) account = owner
      }
      if (!account) {
        account = this.pickAccount(tried, { rotateEveryTurn, firstAttempt: attempt === 0 && !isContinuation })
      }
      if (!account) break
      tried.add(account.id)
      // 只在全新对话（非续轮、非辅助调用）时推进轮换游标：同一对话内保持账号，v5 上下文才能延续。
      if (rotateEveryTurn && attempt === 0 && !isContinuation && !purpose) this.accounts.advanceCursor(account)

      let credential
      try {
        credential = await this.accounts.resolveCredential(account)
      } catch (error) {
        this.accounts.markFailure(account, { error: String(error?.message ?? error) })
        lastError = error
        continue
      }

      const effort = normalizeEffort(reasoningEffort)
      const preferredAgent = this.store.state.settings?.defaultAgentType
      let agentType = preferredAgent === 'solo_agent_lite' || preferredAgent === 'solo_agent_remote'
        ? preferredAgent
        : agentTypeFor(modelKey, account.agentType || undefined)
      let modeType = this.store.state.settings?.maxMode === true && entry.maxMode === true ? MODE_TYPE_MAX : undefined

      // 续轮是否可用：必须同一个账号持有该 context。
      let sessionActive = useCache && usableCache && usableCache.accountId === account.id
        && usableCache.contextId && (usableCache.historyIds?.length ?? 0) > 0

      // 参数自愈: 续轮失效 → fresh transcript；400 去 mode_type → lite→remote；500 也尝试 lite→remote。
      for (let heal = 0; heal < 6; heal += 1) {
        const request = this.buildRequest({
          sessionActive,
          usableCache,
          openAiMessages,
          modelKey,
          displayName,
          tools,
          agentType,
          modeType,
          effort,
          trailingTools,
          lastTurn,
          userCount,
        })
        const { body, fullToOrig, toolInfo } = request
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

          // 续轮上下文失效（stale pod / 4001 / 5100013）→ 丢弃缓存，用完整 transcript 重开。
          if (sessionActive && (status === 400 || status === 403 || status === 404 || status === 410 || code === 4001 || code === 5100013)) {
            sessionActive = false
            useCache = false
            cacheInvalidated = true
            if (sessionKey) this.sessions.delete(sessionKey)
            continue
          }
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

        // SSE 处理（含 ToolSearch 发现轮续轮 + 空回复自动续写）
        if (!response.body) throw new Error('dsh-trae: 上游未返回流')

        const state = new V5StreamState()
        let sawOutput = false
        let rotated = false
        let broken = false
        let brokenFailure
        let contextId = request.contextId
        let historyIds = [...request.historyIds]
        let conversationId = request.conversationId
        let agentRunId = request.agentRunId
        let turnState = { ...request.turn }
        let round = 0
        let emptyContinues = 0
        let finalCalls = []
        let finalRoundText = ''

        try {
          while (true) {
            const accum = new ToolCallAccum(fullToOrig)
            state.beginRound()
            let roundText = ''

            for await (const frame of iterV5Sse(response.body)) {
              const translated = translateV5Event(frame, accum)
              if (!translated) continue
              if (translated.event === 'meta') {
                const meta = translated.data ?? {}
                if (meta.contextId) contextId = meta.contextId
                if (meta.historyId) {
                  const hid = String(meta.historyId)
                  if (!historyIds.includes(hid)) historyIds.push(hid)
                }
                if (meta.conversationId) conversationId = String(meta.conversationId)
                if (meta.agentRunId) agentRunId = String(meta.agentRunId)
                if (meta.sessionId) turnState.session_id = String(meta.sessionId)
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
                if (chunk.type === 'text-delta') roundText += chunk.text ?? ''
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
              const contBody = buildV5ContinueBody({ contextId, historyIds, conversationId, agentRunId, turn: turnState, toolResults: results })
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
            finalCalls = []
            for (const call of calls) {
              if (call.name === 'DeferExecuteTool') {
                const unwrapped = unwrapDeferCall(call, fullToOrig)
                if (unwrapped) finalCalls.push({ id: call.id || unwrapped.id, name: unwrapped.name, arguments: unwrapped.arguments, rawName: 'DeferExecuteTool' })
              } else if (call.name === 'ToolSearch') {
                continue
              } else {
                finalCalls.push({ id: call.id, name: call.name, arguments: call.arguments, rawName: call.rawName || call.name })
              }
            }
            finalRoundText = roundText

            // 退化完成：上游正常 stop，但既没有文本也没有工具调用（常见为只输出了 reasoning）。
            // 不能让 DSH 把它当成任务完成 —— 先尝试在同一上下文里自动续写。
            const truncated = ['length', 'max_tokens'].includes(String(state.finishReason ?? ''))
            if (finalCalls.length === 0 && roundText.trim() === '' && !truncated) {
              if (emptyContinues < MAX_EMPTY_CONTINUATIONS && contextId && historyIds.length > 0) {
                emptyContinues += 1
                round += 1
                const contBody = buildV5FollowUpBody({
                  contextId,
                  historyIds,
                  conversationId,
                  agentRunId,
                  text: CONTINUE_TEXT,
                })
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
                  throw new Error(`dsh-trae: 续写网络错误 ${error?.message ?? error}`)
                }
                if (!contResponse.ok) {
                  const text = await contResponse.text().catch(() => '')
                  throw new Error(`dsh-trae: 续写 HTTP ${contResponse.status} ${text.slice(0, 300)}`)
                }
                if (!contResponse.body) throw new Error('dsh-trae: 续写未返回流')
                response = contResponse
                continue
              }
              broken = true
              brokenFailure = { code: 'EMPTY_RESPONSE', message: '上游只返回了推理内容，没有文本或工具调用，任务未完成' }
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

        // 更新/清理会话上下文缓存（续轮的基础）。
        if (sessionKey) {
          if (!broken && contextId && historyIds.length > 0) {
            this.sessions.put(sessionKey, {
              accountId: account.id,
              contextId,
              historyIds: [...historyIds],
              conversationId,
              agentRunId,
              turn: {
                ...turnState,
                conversation_id: conversationId,
                agent_run_id: agentRunId,
              },
              pendingToolCalls: Object.fromEntries(finalCalls.map(call => [call.id, call.rawName || call.name])),
              fullToOrig,
              toolInfo,
              toolSignature,
              userCount,
              finalText: finalRoundText,
            })
          } else if (broken) {
            this.sessions.delete(sessionKey)
          }
        }

        for (const chunk of state.finish(broken ? { broken: true, failure: brokenFailure ?? { code: 'SERVER', message: 'stream interrupted' } } : {})) yield chunk
        return
      }
    }

    if (rotateEveryTurn && tried.size > 0 && !isContinuation && !purpose) {
      const last = this.store.getAccount([...tried].at(-1))
      if (last) this.accounts.advanceCursor(last)
    }
    throw lastError ?? new Error('dsh-trae: 没有可用账号（请先在设置中添加 TRAE 账号）')
  }

  buildRequest({ sessionActive, usableCache, openAiMessages, modelKey, displayName, tools, agentType, modeType, effort, trailingTools, lastTurn, userCount }) {
    const fresh = () => {
      const { body, fullToOrig, toolInfo } = buildV5Body({ messages: openAiMessages, modelKey, displayName, tools, agentType, modeType, effort })
      return {
        body,
        fullToOrig,
        toolInfo,
        contextId: '',
        historyIds: [],
        conversationId: body.turn?.conversation_id ?? '',
        agentRunId: body.turn?.agent_run_id ?? '',
        turn: { ...(body.turn ?? {}) },
      }
    }

    if (sessionActive && usableCache) {
      const base = {
        contextId: usableCache.contextId,
        historyIds: [...usableCache.historyIds],
        conversationId: usableCache.conversationId,
        agentRunId: usableCache.agentRunId,
        turn: { ...(usableCache.turn ?? {}) },
        fullToOrig: usableCache.fullToOrig,
        toolInfo: usableCache.toolInfo,
      }
      const pending = usableCache.pendingToolCalls ?? {}
      if (trailingTools.length > 0 && trailingTools.some(message => pending[String(message.tool_call_id ?? '')])) {
        const results = trailingTools.map(message => {
          const tid = String(message.tool_call_id ?? '')
          const content = String(message.content ?? '')
          return {
            tool_call_id: tid,
            tool_name: pending[tid] || message.name || '',
            status: message.is_error ? 'error' : 'success',
            content,
            output: content,
            is_truncated: false,
          }
        })
        const body = buildV5ContinueBody({ contextId: base.contextId, historyIds: base.historyIds, conversationId: base.conversationId, agentRunId: base.agentRunId, turn: base.turn, toolResults: results })
        return { ...base, body }
      }
      if (lastTurn?.role === 'user' && userCount > (usableCache.userCount ?? 0)) {
        const body = buildV5FollowUpBody({
          contextId: base.contextId,
          historyIds: base.historyIds,
          conversationId: base.conversationId,
          agentRunId: base.agentRunId,
          text: textOfContent(lastTurn.content) || 'Continue.',
        })
        return { ...base, body }
      }
    }
    return fresh()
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

function analyzeTurns(messages) {
  const turns = (messages ?? []).filter(message => !['system', 'developer'].includes(String(message?.role ?? '').toLowerCase()))
  const trailingTools = []
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'tool') trailingTools.unshift(turns[i])
    else break
  }
  const userCount = turns.filter(message => message.role === 'user').length
  return { turns, trailingTools, lastTurn: turns[turns.length - 1], userCount }
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return undefined }
}
