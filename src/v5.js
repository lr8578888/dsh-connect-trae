/**
 * TRAE CN / SOLO CN 协议层。
 *
 * 只实现 v5 主链路：POST https://trae-api-cn.mchost.guru/api/agent/v5/generate
 * （明文 JSON 请求 + SSE 响应），与 buddy-proxy v5_chat.py 对齐：
 *   - 设备号派生 cnChatDevice
 *   - 请求头对齐官方客户端 Trae/3.4.38
 *   - system/developer → run_context.base_render_context.raw_rules
 *   - 多轮历史转写为 "## Conversation Transcript" 文本块
 *   - OpenAI 工具 → run_context.capabilities（mcp_codex_ 前缀）
 *   - SSE 事件 → 统一输出事件
 */

import { cnChatDevice, randomHex, sha256Hex, uuid4 } from './crypto.js'

export const TRAE_HOST = 'https://trae-api-cn.mchost.guru'
export const TRAE_CONSOLE_HOST = 'https://www.trae.cn'
export const TRAE_OAUTH_HOST = 'https://api.trae.com.cn'
export const TRAE_V5_PATH = '/api/agent/v5/generate'
export const TRAE_CATALOG_PATH = '/api/ide/v1/get_detail_param'
export const TRAE_EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
export const TRAE_USER_INFO_PATH = '/cloudide/api/v3/trae/GetUserInfo'

export const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
export const CLIENT_ID = 'en1oxy7wnw8j9n'
export const IDE_VERSION = '3.4.38'
export const VERSION_CODE = '20261216'
export const USER_AGENT = 'Trae/3.4.38'
export const LOGIN_PLUGIN_VERSION = '2.3.62834'
export const LOGIN_IDE_VERSION = '0.1.52'
export const MODE_TYPE_MAX = 2
export const CALLBACK_PORT = 18080

export const REMOTE_AGENT_MODELS = new Set([
  'Kuka-T',
  'Doubao-Seed-Code',
  'qwen3.8-flash',
  'deepseek-v4.1-flash-1214',
  'doubao-seed-2.2-turbo',
])

const TRANSCRIPT_MAX_CHARS = 120000
const TRANSCRIPT_TOOL_CAP = 16000
const TRANSCRIPT_ARGS_CAP = 6000

// ── 通用 ────────────────────────────────────────────────────────────────

export function textOfContent(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part
      if (!part || typeof part !== 'object') return ''
      if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return String(part.text ?? '')
      if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') return '[image attached]'
      return ''
    }).filter(Boolean).join('\n')
  }
  return String(content)
}

function clip(text, cap, marker) {
  const value = String(text ?? '')
  return value.length > cap ? value.slice(0, cap) + marker : value
}

/** 保留尾部（最新内容）的截断：长工具输出/长转录的结尾通常是关键结果。 */
function tailClip(text, cap, marker) {
  const value = String(text ?? '')
  return value.length > cap ? marker + value.slice(-cap) : value
}

function toolNameOf(tool) {
  return String(tool?.function?.name ?? tool?.name ?? '')
}

function toolArgsOf(tool) {
  const args = tool?.function?.arguments ?? tool?.arguments ?? ''
  return typeof args === 'string' ? args : JSON.stringify(args ?? {})
}

function serializeToolArgs(args, cap) {
  const text = typeof args === 'string' ? args : JSON.stringify(args ?? {})
  return clip(text, cap, '\n...(arguments abbreviated)...')
}

// ── 请求头 ──────────────────────────────────────────────────────────────

export function v5Headers(credential, { stream = true, requestId = uuid4() } = {}) {
  const token = String(credential?.access_token ?? '')
  const uid = String(credential?.uid ?? '')
  const [deviceId, machineId] = cnChatDevice(uid, credential?.device_id, credential?.machine_id)
  return {
    Accept: stream ? 'text/event-stream' : 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'X-Ide-Token': token,
    'X-Uid': uid,
    'X-Machine-Id': machineId,
    'X-Device-Id': deviceId,
    'X-App-Id': APP_ID,
    'X-App-Version': IDE_VERSION,
    'X-Ide-Version': IDE_VERSION,
    'X-Ide-Version-Code': VERSION_CODE,
    'X-App-Version-Code': VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'mac',
    'X-OS-Version': 'macOS 27.2.1',
    'Request-Traffic-Type': 'prod',
    'X-Trae-Request-ID': requestId,
    'X-Harness': 'true',
  }
}

export function catalogHeaders(credential) {
  const token = String(credential?.access_token ?? '')
  const uid = String(credential?.uid ?? '')
  const [deviceId, machineId] = cnChatDevice(uid, credential?.device_id, credential?.machine_id)
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-Cloudide-Token': token,
    'X-Ide-Token': token,
    'X-Uid': uid,
    'X-Machine-Id': machineId,
    'X-Device-Id': deviceId,
    'X-App-Id': APP_ID,
    'X-App-Version': IDE_VERSION,
    'X-Ide-Version': IDE_VERSION,
    'X-Ide-Version-Code': VERSION_CODE,
    'X-App-Version-Code': VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'mac',
    'X-OS-Version': 'macOS 27.2.1',
    'Request-Traffic-Type': 'prod',
  }
}

// ── 工具能力映射 ────────────────────────────────────────────────────────

function sanitizeToolName(name) {
  let safe = String(name ?? '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (!safe) safe = 'tool'
  return safe.slice(0, 60)
}

/**
 * OpenAI tools → v5 capabilities（与 dsh-connect-trae 的 v5 桥一致）。
 *
 * 云端对 deepseek 等模型默认只暴露 ToolSearch / DeferExecuteTool 两个延迟加载入口，
 * 工具本体挂在 mcp_tools 的 client server 下、由云端按需发现；模型调 DeferExecuteTool
 * 时才把真实工具名与参数交回给客户端执行。
 * 返回 { capabilities, fullToOrig, toolInfo }。
 */
export function buildMcpCapabilities(tools) {
  const list = Array.isArray(tools) ? tools : []
  if (list.length === 0) return { capabilities: undefined, fullToOrig: new Map(), toolInfo: new Map() }
  const used = new Map()
  const fullToOrig = new Map()
  const toolInfo = new Map()
  const mcpTools = []
  for (const tool of list) {
    const origName = toolNameOf(tool)
    if (!origName) continue
    let safe = sanitizeToolName(origName)
    const count = (used.get(safe) ?? 0) + 1
    used.set(safe, count)
    if (count > 1) safe = `${safe}_${count}`
    fullToOrig.set(safe, origName)
    const fn = tool?.function ?? tool
    const description = String(fn?.description ?? '')
    const schema = JSON.stringify(fn?.parameters ?? { type: 'object', properties: {} })
    toolInfo.set(safe, { name: safe, description, schema })
    mcpTools.push({
      name: safe,
      label: null,
      full_label: safe,
      description,
      input_schema: schema,
    })
  }
  if (mcpTools.length === 0) return { capabilities: undefined, fullToOrig, toolInfo }
  return {
    capabilities: {
      available_tool_list: ['ToolSearch', 'DeferExecuteTool'],
      mcp_tool_names: { client: mcpTools.map(tool => tool.name) },
      mcp_tools: [{
        server_name: 'client',
        server_label: null,
        description: null,
        defer_loading_server_name: 'client',
        tools: mcpTools,
      }],
    },
    fullToOrig,
    toolInfo,
  }
}

export function restoreToolName(fullLabel, fullToOrig) {
  const key = String(fullLabel ?? '')
  if (fullToOrig?.has(key)) return fullToOrig.get(key)
  return key
}

export function parseJsonSafe(text) {
  if (text && typeof text === 'object') return text
  try { return JSON.parse(String(text ?? '')) } catch { return undefined }
}

/** 从 ToolSearch 调用的参数里取要查找的工具名列表。 */
export function toolSearchNamesFromCall(call) {
  const args = parseJsonSafe(call?.arguments ?? call?.function?.arguments ?? '')
  const raw = args?.tool_names ?? args?.toolNames ?? args?.names ?? args?.queries ?? args?.query ?? []
  const list = Array.isArray(raw) ? raw : [raw]
  return list.map(item => String(item ?? '').trim()).filter(Boolean)
}

/** ToolSearch 结果文本（回给上游续轮用）。 */
export function toolSearchResultText(names, toolInfo) {
  const wanted = Array.isArray(names) ? names.map(String) : []
  const found = []
  for (const name of wanted) {
    const info = toolInfo?.get?.(name)
    if (info) found.push(info)
  }
  if (found.length === 0) return `No tools found for: ${wanted.join(', ') || '(empty)'}`
  const parts = [`Found ${found.length} tool(s). Use DeferExecuteTool to invoke them.`]
  for (const info of found) {
    parts.push(`\n## ${info.name}\n${info.description || '(no description)'}\n\nParameters:\n\`\`\`json\n${info.schema}\n\`\`\``)
  }
  return parts.join('\n')
}

/** DeferExecuteTool 调用 → 真实工具调用 { id, name, arguments }。 */
export function unwrapDeferCall(call, fullToOrig) {
  const args = parseJsonSafe(call?.arguments ?? call?.function?.arguments ?? '')
  if (!args || typeof args !== 'object') return undefined
  const rawName = String(args.toolName ?? args.tool_name ?? args.name ?? '')
  if (!rawName) return undefined
  const params = args.params ?? args.arguments ?? args.input ?? args.args ?? {}
  return {
    id: call?.id ?? call?.tool_call_id ?? '',
    name: restoreToolName(rawName, fullToOrig),
    arguments: typeof params === 'string' ? params : JSON.stringify(params ?? {}),
  }
}

/** 保留首部（原始任务目标）与尾部（最新进展），中间截断。 */
export function keepHeadAndTail(text, cap, headCap = 3000) {
  const value = String(text ?? '')
  if (value.length <= cap) return value
  const marker = '\n...(earlier middle history truncated)...\n'
  const head = value.slice(0, Math.min(headCap, Math.max(0, cap - marker.length)))
  const tailLength = Math.max(0, cap - head.length - marker.length)
  return head + marker + (tailLength > 0 ? value.slice(-tailLength) : '')
}

/** ToolSearch 发现轮的续轮请求体（最小形态）。 */
export function buildV5ContinueBody({ contextId, historyIds, conversationId, agentRunId, turn, toolResults }) {
  const body = {
    history_id_list: [...new Set((historyIds ?? []).filter(Boolean))],
    turn: {
      ...(turn ?? {}),
      conversation_id: conversationId || turn?.conversation_id,
      agent_run_id: agentRunId || turn?.agent_run_id,
    },
    input: { tool_results: { results: toolResults } },
  }
  if (contextId) body.context_id = contextId
  return body
}

/**
 * 新用户消息在已有 v5 上下文上的续轮请求体。
 *
 * 实测：带 context_id 的 user_message 续轮不能带 run_context（带则 400 4001），
 * 工具能力沿用创建该 context 时注册的 capabilities。
 */
export function buildV5FollowUpBody({ contextId, historyIds, conversationId, agentRunId, userMessageId, text }) {
  const body = {
    history_id_list: [...new Set((historyIds ?? []).filter(Boolean))],
    turn: {
      session_id: conversationId,
      conversation_id: conversationId,
      user_message_id: userMessageId || uuid4(),
      agent_run_id: agentRunId || uuid4(),
    },
    input: { user_message: { messages: [{ type: 'text', text_content: text || 'Continue.' }] } },
  }
  if (contextId) body.context_id = contextId
  return body
}

// ── 多轮历史转写 ────────────────────────────────────────────────────────

function formatTurn(message) {
  const role = String(message?.role ?? '').toLowerCase()
  const text = tailClip(textOfContent(message?.content), TRANSCRIPT_TOOL_CAP, '...(tool output truncated)...\n')
  if (role === 'assistant') {
    const parts = []
    if (text.trim()) parts.push('Assistant: ' + text)
    for (const call of message.tool_calls ?? []) {
      const name = toolNameOf(call)
      const args = serializeToolArgs(call?.function?.arguments ?? call?.arguments, TRANSCRIPT_ARGS_CAP)
      parts.push(`Assistant [tool_call ${name}(${call?.id ?? ''})]: ${args}`)
    }
    return parts.join('\n') || 'Assistant: (empty)'
  }
  if (role === 'tool') {
    const name = message?.name ?? message?.tool_call_id ?? ''
    return `Tool(${name}): ${text || '(empty)'}`
  }
  return `User: ${text || '(empty)'}`
}

/** 把 OpenAI 消息数组转成 v5 的单条 user 文本。 */
export function userTextForTurns(messages) {
  const turns = (messages ?? []).filter(message => !['system', 'developer'].includes(String(message?.role ?? '').toLowerCase()))
  if (turns.length === 0) return ''
  const last = turns[turns.length - 1]
  const lastRole = String(last?.role ?? '').toLowerCase()
  if (turns.length === 1 && lastRole === 'user') return textOfContent(turns[0].content)
  const parts = turns.slice(0, -1).map(formatTurn).filter(Boolean)
  let transcript = parts.join('\n\n')
  if (transcript.length > TRANSCRIPT_MAX_CHARS) {
    transcript = keepHeadAndTail(transcript, TRANSCRIPT_MAX_CHARS)
  }
  if (lastRole === 'user') {
    const tail = 'User (latest): ' + (textOfContent(last?.content) || '')
    if (transcript) {
      return `## Conversation Transcript\n\n${transcript}\n\n${tail}\n\nRespond to the latest user message above.`
    }
    return tail.replace(/^User \(latest\): /, '')
  }
  const lastTurn = formatTurn(last)
  if (lastTurn) transcript = transcript ? `${transcript}\n\n${lastTurn}` : lastTurn
  return `## Conversation Transcript\n\n${transcript}\n\nContinue directly from the latest tool outputs above.`
}

// ── agent type / effort ─────────────────────────────────────────────────

const rememberedAgentTypes = new Map()

export function agentTypeFor(modelKey, hint) {
  const key = String(modelKey ?? '')
  if (hint === 'solo_agent_lite' || hint === 'solo_agent_remote') return hint
  if (rememberedAgentTypes.has(key)) return rememberedAgentTypes.get(key)
  // solo_agent_lite 对第三方网关稳定返回 403 4011，默认一律走 remote。
  return 'solo_agent_remote'
}

export function rememberAgentType(modelKey, agentType) {
  rememberedAgentTypes.set(String(modelKey ?? ''), agentType)
}

export function resetRememberedAgentTypes() {
  rememberedAgentTypes.clear()
}

const EFFORT_CANONICAL = {
  none: 'none', off: 'none', disabled: 'none',
  minimal: 'light', light: 'light', low: 'light',
  medium: 'medium', med: 'medium', balanced: 'medium',
  high: 'high',
  xhigh: 'extra_high', extra_high: 'extra_high', ultra: 'extra_high', max: 'extra_high',
}

export function normalizeEffort(effort) {
  if (!effort) return undefined
  return EFFORT_CANONICAL[String(effort).toLowerCase()]
}

// ── 请求体 ──────────────────────────────────────────────────────────────

/**
 * @param {object} options
 * @param {Array} options.messages OpenAI 风格消息（含 role/content/tool_calls/tool_call_id/name）
 * @param {string} options.modelKey 对外小写 id
 * @param {string} options.displayName 展示名（v5 model_name）
 * @param {Array} options.tools OpenAI tools
 * @param {string} options.agentType solo_agent_lite | solo_agent_remote
 * @param {number} [options.modeType] 仅 Max 时传 2
 * @param {string} [options.effort] 归一后的 effort
 * @param {boolean} [options.continueContext] 是否使用已有 context_id/history_id_list 续轮
 * @param {string} [options.contextId]
 * @param {string[]} [options.historyIds]
 * @param {object} [options.toolResults] 工具结果续轮
 */
export function buildV5Body(options) {
  const { messages = [], modelKey, displayName, tools, agentType = 'solo_agent_lite', modeType, effort, contextId, historyIds, toolResults, conversationId: givenConversationId, agentRunId: givenAgentRunId, userMessageId: givenUserMessageId, turn } = options

  const systemParts = []
  for (const message of messages) {
    const role = String(message?.role ?? '').toLowerCase()
    if (role === 'system' || role === 'developer') systemParts.push(textOfContent(message?.content))
  }
  const userText = userTextForTurns(messages)
  const { capabilities, fullToOrig, toolInfo } = buildMcpCapabilities(tools)

  const rawRules = []
  if (systemParts.filter(Boolean).length > 0) {
    rawRules.push({ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemParts.filter(Boolean).join('\n\n'), rule_type: 'always_apply' })
  }
  if (capabilities) {
    rawRules.push({
      file_path: 'TOOL_ROUTING.md',
      content: 'Use the available tools to act on the user request. If a tool is deferred, call ToolSearch with its name, then call DeferExecuteTool with { "toolName": "<name>", "params": { ... } }.',
      rule_type: 'always_apply',
    })
  }

  const conversationId = givenConversationId || turn?.conversation_id || randomHex(12)
  const agent = { agent_type: agentType, config_name: modelKey, model_name: displayName || modelKey }
  if (modeType === MODE_TYPE_MAX) agent.mode_type = MODE_TYPE_MAX
  if (effort) {
    agent.reasoning_effort = effort
    agent.reasoning_effort_level = effort
    if (effort === 'none') agent.thinking_type = 'disabled'
  }

  const body = {
    history_id_list: historyIds ? [...historyIds] : [],
    turn: {
      session_id: turn?.session_id || conversationId,
      conversation_id: conversationId,
      user_message_id: givenUserMessageId || turn?.user_message_id || uuid4(),
      agent_run_id: givenAgentRunId || turn?.agent_run_id || uuid4(),
    },
    input: toolResults
      ? { tool_results: { results: toolResults } }
      : { user_message: { messages: [{ type: 'text', text_content: userText }] } },
    run_context: { agent },
  }
  if (contextId) body.context_id = contextId
  if (rawRules.length > 0) body.run_context.base_render_context = { raw_rules: rawRules }
  if (capabilities) body.run_context.capabilities = capabilities
  return { body, fullToOrig, toolInfo }
}

// ── SSE 解析 ────────────────────────────────────────────────────────────

/** 解析 SSE 文本流，逐帧 yield { id, event, data }。 */
export async function* iterV5Sse(stream) {
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let dataLines = []
  let frameId = ''

  const flush = () => {
    if (dataLines.length === 0) return undefined
    const raw = dataLines.join('\n')
    let data
    try { data = JSON.parse(raw) } catch { data = raw }
    const frame = { id: frameId, event: eventName || 'message', data }
    eventName = ''
    dataLines = []
    frameId = ''
    return frame
  }

  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (line === '') {
        const frame = flush()
        if (frame) yield frame
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'event') eventName = value
      else if (field === 'data') dataLines.push(value)
      else if (field === 'id') frameId = value
    }
  }
  buffer += decoder.decode()
  if (buffer.trim() !== '') {
    const line = buffer.replace(/\r$/, '')
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  const last = flush()
  if (last) yield last
}

// ── 工具调用累加 ────────────────────────────────────────────────────────

function deepMerge(target, source) {
  if (Array.isArray(source)) return source
  if (typeof source === 'string' && typeof target === 'string') return target + source
  if (!source || typeof source !== 'object') return source
  const out = (target && typeof target === 'object' && !Array.isArray(target)) ? { ...target } : {}
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value)
    } else if (typeof value === 'string' && typeof out[key] === 'string') {
      // v5 的分片是「累计增量」：同一字段的后续分片要拼接到已有值后面。
      out[key] = out[key] + value
    } else {
      out[key] = value
    }
  }
  return out
}

/** 把分片到达的 arguments_delta 合并成一个 JSON 字符串。 */
export function mergeArgumentFragments(fragments) {
  const list = (fragments ?? []).filter(fragment => typeof fragment === 'string' && fragment !== '')
  if (list.length === 0) return ''
  if (list.length === 1) return list[0]
  const whole = list.join('')
  if (parseJsonSafe(whole) !== undefined) return whole
  const parsed = []
  for (const fragment of list) {
    const value = parseJsonSafe(fragment)
    if (value === undefined) return whole
    parsed.push(value)
  }
  let merged = {}
  for (const value of parsed) merged = deepMerge(merged, value)
  return JSON.stringify(merged)
}

export class ToolCallAccum {
  constructor(fullToOrig) {
    this.fullToOrig = fullToOrig ?? new Map()
    this.slots = new Map()
  }

  feed(obj) {
    const index = Number.isInteger(obj?.index) ? obj.index : 0
    let slot = this.slots.get(index)
    if (!slot) {
      slot = { index, id: '', name: '', rawName: '', arguments: '', fragments: [] }
      this.slots.set(index, slot)
    }
    const id = obj?.tool_call_id ?? obj?.id
    if (id) slot.id = String(id)
    const name = obj?.tool_name ?? obj?.name
    if (name) {
      slot.rawName = String(name)
      slot.name = restoreToolName(name, this.fullToOrig)
    }
    const fragment = obj?.arguments_delta ?? obj?.arguments ?? ''
    const text = typeof fragment === 'string' ? fragment : (fragment == null ? '' : JSON.stringify(fragment))
    if (text) {
      slot.arguments += text
      slot.fragments.push(text)
    }
    if (!slot.id) slot.id = `call_${sha256Hex(`${index}:${slot.name}`).slice(0, 24)}`
    return {
      index,
      id: slot.id,
      type: 'function',
      function_call: { name: slot.name, arguments: text },
    }
  }

  final() {
    return [...this.slots.values()].map(slot => ({
      index: slot.index,
      id: slot.id || `call_${sha256Hex(String(slot.index)).slice(0, 24)}`,
      type: 'function',
      function: { name: slot.name, arguments: slot.arguments },
    }))
  }

  /** 合并分片后的调用列表：[{ index, id, name, arguments }]。 */
  calls() {
    return [...this.slots.values()].map(slot => ({
      index: slot.index,
      id: slot.id || `call_${sha256Hex(String(slot.index)).slice(0, 24)}`,
      name: slot.name,
      rawName: slot.rawName || slot.name,
      arguments: mergeArgumentFragments(slot.fragments) || slot.arguments,
    }))
  }
}

// ── 事件翻译 ────────────────────────────────────────────────────────────

/**
 * v5 SSE 帧 → 统一输出事件。
 * 返回 { event, data } 或 undefined。
 */
export function translateV5Event(frame, accum) {
  const name = frame.event
  const obj = frame.data ?? {}
  switch (name) {
    case 'reasoning_delta':
      return { event: 'output', data: { reasoning_content: String(obj.delta ?? '') } }
    case 'output_text_delta':
      return { event: 'output', data: { response: String(obj.delta ?? '') } }
    case 'tool_call_delta':
      return { event: 'output', data: { tool_calls: [accum.feed(obj)] } }
    case 'token_usage':
      return { event: 'token_usage', data: normalizeUsage(obj) }
    case 'context_config':
      return { event: 'meta', data: { contextId: obj.context_id ?? obj.contextId ?? '' } }
    case 'history': {
      const history = obj.history ?? obj
      return {
        event: 'meta',
        data: {
          historyId: history?.history_id ?? '',
          conversationId: history?.conversation_id ?? '',
          agentRunId: history?.agent_run_id ?? '',
          sessionId: history?.session_id ?? '',
        },
      }
    }
    case 'metadata':
      return {
        event: 'meta',
        data: {
          allowedTools: obj.allowed_tool_names,
          allowedDeferred: obj.allowed_deferred_tool_names,
        },
      }
    case 'request_completion': {
      const status = String(obj.status ?? '').toLowerCase()
      if (status && !['completed', 'success', 'stop'].includes(status)) {
        return { event: 'error', data: { code: obj.code ?? 500, message: `v5 request ${status}` } }
      }
      return { event: 'done', data: { finish_reason: obj.finish_reason || 'stop' } }
    }
    case 'error':
      return { event: 'error', data: { code: obj.code ?? 500, message: obj.message ?? obj.error ?? 'v5 upstream error' } }
    default:
      return undefined
  }
}

function pickNumber(...values) {
  for (const value of values) {
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return 0
}

/** 多轮 discovery 的 usage 相加（v5 每个续轮各报一次）。 */
function addUsage(a, b) {
  if (!a) return b
  if (!b) return a
  return {
    prompt_tokens: pickNumber(a.prompt_tokens) + pickNumber(b.prompt_tokens),
    completion_tokens: pickNumber(a.completion_tokens) + pickNumber(b.completion_tokens),
    total_tokens: pickNumber(a.total_tokens) + pickNumber(b.total_tokens),
    cache_read_input_tokens: pickNumber(a.cache_read_input_tokens) + pickNumber(b.cache_read_input_tokens),
    cache_creation_input_tokens: pickNumber(a.cache_creation_input_tokens) + pickNumber(b.cache_creation_input_tokens),
    reasoning_tokens: pickNumber(a.reasoning_tokens) + pickNumber(b.reasoning_tokens),
  }
}

export function normalizeUsage(obj) {
  const prompt = pickNumber(obj?.prompt_tokens, obj?.input_tokens)
  const completion = pickNumber(obj?.completion_tokens, obj?.output_tokens)
  const cached = pickNumber(
    obj?.cache_read_input_tokens,
    obj?.prompt_cache_hit_tokens,
    obj?.cached_tokens,
    obj?.prompt_tokens_details?.cached_tokens,
  )
  const cacheCreation = pickNumber(obj?.cache_creation_input_tokens, obj?.prompt_tokens_details?.cache_write_tokens)
  const reasoning = pickNumber(
    obj?.reasoning_tokens,
    obj?.completion_tokens_details?.reasoning_tokens,
  )
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: pickNumber(obj?.total_tokens, prompt + completion),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheCreation,
    reasoning_tokens: reasoning,
  }
}

/**
 * v5 流 → DSH StreamChunk 的块状态机。
 *
 * 维护: text/reasoning 各一个块、tool-call 按上游 index 分块、
 * usage 与 finish_reason。首帧按需发 block-start，结束后发 block-end。
 */
export class V5StreamState {
  constructor() {
    this.nextIndex = 0
    this.blocks = [] // { index, kind, key }
    this.text = ''
    this.reasoning = ''
    this.toolCalls = new Map() // upstream index → { index, id, name, arguments }
    this.usage = undefined
    this.finishReason = 'stop'
    this.sawCompletion = false
    this.error = undefined
    this.textBlock = undefined
    this.reasoningBlock = undefined
  }

  /** 多轮 discovery 时，每轮开始前重置本轮状态（usage 跨轮累加）。 */
  beginRound() {
    this.sawCompletion = false
    this.finishReason = 'stop'
    this.error = undefined
  }

  /** 把最终确定的真实工具调用写成 tool-call 块。 */
  setToolCalls(calls) {
    const chunks = []
    for (const call of calls) {
      const index = this.nextIndex++
      const slot = {
        index,
        id: call.id || `call_${sha256Hex(`tool:${index}:${call.name}`).slice(0, 24)}`,
        name: call.name,
        arguments: call.arguments ?? '',
      }
      this.toolCalls.set(index, slot)
      chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
      chunks.push({ type: 'tool-call-delta', index, id: slot.id, name: slot.name, argumentsDelta: slot.arguments })
    }
    return chunks
  }

  /** 处理一个翻译后的事件，返回要 yield 的 chunk 数组。 */
  feed(event, data) {
    const chunks = []
    if (event === 'output') {
      if (data.response !== undefined && data.response !== '') {
        if (!this.textBlock) {
          this.textBlock = { index: this.nextIndex++, kind: 'text' }
          this.blocks.push(this.textBlock)
          chunks.push({ type: 'block-start', index: this.textBlock.index, blockType: 'text' })
        }
        this.text += data.response
        chunks.push({ type: 'text-delta', index: this.textBlock.index, text: data.response })
      }
      if (data.reasoning_content !== undefined && data.reasoning_content !== '') {
        if (!this.reasoningBlock) {
          this.reasoningBlock = { index: this.nextIndex++, kind: 'reasoning' }
          this.blocks.push(this.reasoningBlock)
          chunks.push({ type: 'block-start', index: this.reasoningBlock.index, blockType: 'reasoning' })
        }
        this.reasoning += data.reasoning_content
        chunks.push({ type: 'reasoning-delta', index: this.reasoningBlock.index, text: data.reasoning_content })
      }
      // tool-call 块延迟到确认是真实工具调用后再由 setToolCalls 输出（见 adapter）。
    } else if (event === 'token_usage') {
      this.usage = addUsage(this.usage, data)
    } else if (event === 'done') {
      this.sawCompletion = true
      this.finishReason = data.finish_reason || 'stop'
    } else if (event === 'error') {
      this.error = data
    }
    return chunks
  }

  /** 结束: 发所有 block-end、usage、finish。 */
  finish({ broken = false, failure } = {}) {
    const chunks = []
    for (const block of this.blocks) {
      if (block.kind === 'text') chunks.push({ type: 'block-end', index: block.index, block: { type: 'text', text: this.text } })
      else if (block.kind === 'reasoning') chunks.push({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: this.reasoning } })
    }
    for (const slot of this.toolCalls.values()) {
      chunks.push({ type: 'block-end', index: slot.index, block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.arguments } })
    }
    chunks.push({ type: 'usage', usage: mapUsage(this.usage) })
    // 若已收到逐帧错误（event: error）但没有 request_completion，也视为失败收尾，
    // 避免把上游错误静默当成正常 stop 完成。
    if (!this.sawCompletion && !this.error) {
      broken = true
      failure = failure ?? { code: 'SERVER', message: '上游 SSE 流缺少 request_completion，连接提前结束' }
    }
    if (broken || failure) {
      chunks.push({ type: 'finish', reason: { kind: 'error', failure: failure ?? { message: 'stream interrupted' } } })
      return chunks
    }
    const reason = String(this.finishReason ?? 'stop')
    if (this.toolCalls.size > 0) chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
    else if (reason === 'length' || reason === 'max_tokens') chunks.push({ type: 'finish', reason: { kind: 'max-tokens' } })
    else chunks.push({ type: 'finish', reason: { kind: 'stop' } })
    return chunks
  }
}

export function mapUsage(usage) {
  const prompt = pickNumber(usage?.prompt_tokens)
  const completion = pickNumber(usage?.completion_tokens)
  const cached = pickNumber(usage?.cache_read_input_tokens)
  const cacheWrite = pickNumber(usage?.cache_creation_input_tokens)
  const reasoning = pickNumber(usage?.reasoning_tokens)
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: Math.max(0, completion),
    totalTokens: Math.max(0, prompt + completion),
    cacheReadTokens: Math.max(0, cached),
    cacheWriteTokens: Math.max(0, cacheWrite),
    reasoningTokens: Math.max(0, reasoning),
  }
}
