/**
 * 纯逻辑单元测试：node --test tests/
 *
 * 不联网；只验证协议构造、SSE 翻译、设备号派生、消息修补、账号存储。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { cnChatDevice, sha256Hex } from '../src/crypto.js'
import {
  buildMcpCapabilities,
  buildV5Body,
  buildV5ContinueBody,
  iterV5Sse,
  mapUsage,
  mergeArgumentFragments,
  normalizeEffort,
  restoreToolName,
  ToolCallAccum,
  toolSearchNamesFromCall,
  toolSearchResultText,
  translateV5Event,
  unwrapDeferCall,
  userTextForTurns,
  V5StreamState,
  v5Headers,
} from '../src/v5.js'
import { parseCatalog, parseRateInfo, formatRateLabel } from '../src/catalog.js'
import { parseTraeCallback, buildTraeLoginUrl } from '../src/oauth.js'
import { repairToolPairing, toOpenAiMessages } from '../src/messages.js'
import { TraeStore, publicAccount } from '../src/state.js'
import { TraeAccounts } from '../src/accounts.js'

const CREDENTIAL = {
  access_token: 'tok',
  refresh_token: 'rt',
  uid: '2496353970684185',
  machine_id: '41bab8ec63704ab5eab97d464d819773',
  device_id: 'cf8798d454d35d2aa05c3f38825c6e6e',
}

test('cnChatDevice 派生 15 位数字 device 与 64 位 hex machine，且稳定', () => {
  const [dev, mid] = cnChatDevice(CREDENTIAL.uid, CREDENTIAL.device_id, CREDENTIAL.machine_id)
  assert.match(dev, /^\d{15}$/)
  assert.match(mid, /^[0-9a-f]{64}$/)
  assert.deepEqual(cnChatDevice(CREDENTIAL.uid, CREDENTIAL.device_id, CREDENTIAL.machine_id), [dev, mid])
  // 已合规的值原样保留
  assert.deepEqual(cnChatDevice('u', '123456789012345', 'a'.repeat(64)), ['123456789012345', 'a'.repeat(64)])
})

test('v5Headers 带齐官方客户端标识与派生的设备号', () => {
  const headers = v5Headers(CREDENTIAL, { requestId: 'req-1' })
  assert.equal(headers.Authorization, 'Cloud-IDE-JWT tok')
  assert.equal(headers['X-App-Id'], '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8')
  assert.equal(headers['X-App-Version'], '3.4.38')
  assert.equal(headers['X-App-Version-Code'], '20261216')
  assert.equal(headers['X-Device-Type'], 'mac')
  assert.equal(headers['X-Harness'], 'true')
  assert.equal(headers['X-Trae-Request-ID'], 'req-1')
  const [dev, mid] = cnChatDevice(CREDENTIAL.uid, CREDENTIAL.device_id, CREDENTIAL.machine_id)
  assert.equal(headers['X-Device-Id'], dev)
  assert.equal(headers['X-Machine-Id'], mid)
})

test('buildMcpCapabilities 清洗工具名并还原（ToolSearch 发现形态）', () => {
  const tools = [
    { type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'fs.read-file', description: 'fs', parameters: { type: 'object' } } },
  ]
  const { capabilities, fullToOrig, toolInfo } = buildMcpCapabilities(tools)
  assert.deepEqual(capabilities.available_tool_list, ['ToolSearch', 'DeferExecuteTool'])
  assert.deepEqual(capabilities.mcp_tool_names, { client: ['get_weather', 'fs_read_file'] })
  const server = capabilities.mcp_tools[0]
  assert.equal(server.server_name, 'client')
  assert.equal(server.defer_loading_server_name, 'client')
  assert.equal(server.tools[0].full_label, 'get_weather')
  assert.equal(server.tools[0].input_schema, '{"type":"object"}')
  assert.equal(restoreToolName('get_weather', fullToOrig), 'get_weather')
  assert.equal(restoreToolName('fs_read_file', fullToOrig), 'fs.read-file')
  assert.equal(toolInfo.get('get_weather').description, 'weather')
})

test('ToolSearch / DeferExecuteTool 往返：发现文本、解包参数、续轮体', () => {
  const tools = [
    { type: 'function', function: { name: 'get_weather', description: 'weather of a city', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
  ]
  const { fullToOrig, toolInfo } = buildMcpCapabilities(tools)
  const searchCall = { id: 'c1', name: 'ToolSearch', arguments: '{"tool_names":["get_weather"]}' }
  assert.deepEqual(toolSearchNamesFromCall(searchCall), ['get_weather'])
  const text = toolSearchResultText(toolSearchNamesFromCall(searchCall), toolInfo)
  assert.match(text, /Found 1 tool\(s\)\. Use DeferExecuteTool to invoke them\./)
  assert.match(text, /## get_weather/)
  const deferCall = { id: 'c2', name: 'DeferExecuteTool', arguments: '{"toolName":"get_weather","params":{"city":"Beijing"}}' }
  assert.deepEqual(unwrapDeferCall(deferCall, fullToOrig), { id: 'c2', name: 'get_weather', arguments: '{"city":"Beijing"}' })
  const cont = buildV5ContinueBody({ contextId: 'ctx-1', historyIds: ['h1', 'h1'], conversationId: 'conv-1', agentRunId: 'run-1', turn: { session_id: 's1', conversation_id: 'old', user_message_id: 'u1', agent_run_id: 'old-run' }, toolResults: [{ tool_call_id: 'c1', tool_name: 'ToolSearch', status: 'success', content: text, is_truncated: false }] })
  assert.equal(cont.context_id, 'ctx-1')
  assert.deepEqual(cont.history_id_list, ['h1'])
  assert.equal(cont.turn.conversation_id, 'conv-1')
  assert.equal(cont.turn.agent_run_id, 'run-1')
  assert.equal(cont.turn.user_message_id, 'u1')
  assert.equal(cont.input.tool_results.results[0].tool_name, 'ToolSearch')
})

test('分片参数合并：整体 JSON、分段对象、非法回退', () => {
  assert.equal(mergeArgumentFragments(['{"city":', '"Beijing"}']), '{"city":"Beijing"}')
  assert.deepEqual(JSON.parse(mergeArgumentFragments(['{"toolName":"get_weather"}', '{"params":{"city":"Beijing"}}'])), { toolName: 'get_weather', params: { city: 'Beijing' } })
  assert.equal(mergeArgumentFragments(['not json', '{bad']), 'not json{bad')
  assert.equal(mergeArgumentFragments([]), '')
})

test('buildV5Body: system → raw_rules，多轮历史 → transcript，Max → mode_type', () => {
  const messages = [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好！' },
    { role: 'user', content: '今天天气？' },
  ]
  const { body } = buildV5Body({
    messages,
    modelKey: 'deepseek-v4.1-flash',
    displayName: 'DeepSeek-V4.1-Flash',
    agentType: 'solo_agent_remote',
    modeType: 2,
    effort: 'high',
  })
  assert.equal(body.run_context.agent.config_name, 'deepseek-v4.1-flash')
  assert.equal(body.run_context.agent.mode_type, 2)
  assert.equal(body.run_context.agent.agent_type, 'solo_agent_remote')
  assert.equal(body.run_context.agent.reasoning_effort, 'high')
  assert.equal(body.run_context.base_render_context.raw_rules[0].content, '你是助手')
  assert.match(body.input.user_message.messages[0].text_content, /## Conversation Transcript/)
  assert.match(body.input.user_message.messages[0].text_content, /今天天气？/)
  assert.match(body.turn.session_id, /^[0-9a-f]{24}$/)
  assert.equal(body.turn.conversation_id, body.turn.session_id)
  // 单轮纯 user 直接透传
  const single = buildV5Body({ messages: [{ role: 'user', content: 'pong' }], modelKey: 'k', displayName: 'K' })
  assert.equal(single.body.input.user_message.messages[0].text_content, 'pong')
})

test('工具结果轮：最后一条是 tool 时要求续写', () => {
  const text = userTextForTurns([
    { role: 'user', content: '天气' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"temp":20}' },
  ])
  assert.match(text, /Tool\(c1\): \{"temp":20\}/)
  assert.match(text, /Continue directly from the latest tool outputs above\./)
})

test('normalizeEffort 归一', () => {
  assert.equal(normalizeEffort('low'), 'light')
  assert.equal(normalizeEffort('xhigh'), 'extra_high')
  assert.equal(normalizeEffort('none'), 'none')
  assert.equal(normalizeEffort(undefined), undefined)
})

test('iterV5Sse + translateV5Event + V5StreamState 生成 DSH chunks', async () => {
  const sse = [
    'event: output_text_delta',
    'data: {"delta":"pong"}',
    '',
    'event: token_usage',
    'data: {"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"cache_read_input_tokens":4}',
    '',
    'event: request_completion',
    'data: {"status":"completed","finish_reason":"stop"}',
    '',
  ].join('\n')
  const encoder = new TextEncoder()
  async function* source() { yield encoder.encode(sse) }

  const accum = new ToolCallAccum(new Map())
  const state = new V5StreamState()
  const chunks = []
  for await (const frame of iterV5Sse(source())) {
    const t = translateV5Event(frame, accum)
    if (!t) continue
    chunks.push(...state.feed(t.event, t.data))
  }
  chunks.push(...state.finish())

  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'text' })
  assert.deepEqual(chunks[1], { type: 'text-delta', index: 0, text: 'pong' })
  assert.deepEqual(chunks[2], { type: 'block-end', index: 0, block: { type: 'text', text: 'pong' } })
  assert.deepEqual(chunks[3], {
    type: 'usage',
    usage: { inputTokens: 6, outputTokens: 2, totalTokens: 12, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 0 },
  })
  assert.deepEqual(chunks[4], { type: 'finish', reason: { kind: 'stop' } })
})

test('tool_call_delta → tool-call 块与 finish tool-calls', async () => {
  const sse = [
    'event: tool_call_delta',
    'data: {"index":0,"tool_call_id":"call_1","tool_name":"get_weather","arguments_delta":"{\\"city\\":\\"Beijing\\"}"}',
    '',
    'event: request_completion',
    'data: {"status":"completed","finish_reason":"tool_calls"}',
    '',
  ].join('\n')
  const encoder = new TextEncoder()
  async function* source() { yield encoder.encode(sse) }

  const { fullToOrig } = buildMcpCapabilities([{ name: 'get_weather', description: '', parameters: {} }])
  const accum = new ToolCallAccum(fullToOrig)
  const state = new V5StreamState()
  for await (const frame of iterV5Sse(source())) {
    const t = translateV5Event(frame, accum)
    if (!t) continue
    state.feed(t.event, t.data)
  }
  // 真实工具调用在 adapter 里解包后统一写入
  const chunks = state.setToolCalls(accum.calls())
  chunks.push(...state.finish())

  const delta = chunks.find(chunk => chunk.type === 'tool-call-delta')
  assert.equal(delta.id, 'call_1')
  assert.equal(delta.name, 'get_weather')
  const end = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(end.block, { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"Beijing"}' })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('error 帧保留 code', async () => {
  const sse = 'event: error\ndata: {"code":4011,"message":"rate limit"}\n\n'
  const encoder = new TextEncoder()
  async function* source() { yield encoder.encode(sse) }
  const frames = []
  for await (const frame of iterV5Sse(source())) frames.push(frame)
  assert.equal(frames.length, 1)
  const t = translateV5Event(frames[0], new ToolCallAccum())
  assert.equal(t.event, 'error')
  assert.equal(t.data.code, 4011)
})

test('parseCatalog 解析 get_detail_param 并过滤隐藏项', () => {
  const payload = {
    config_info_list: [
      {
        config_name: 'deepseek-v4.1-flash',
        config_switch: true,
        display_config: { display_name: 'DeepSeek-V4.1-Flash', multimodal: true, max_mode: true, is_invisible_to_user: false },
        context_window_tokens: { dev: 350000, max: 1000000 },
        display_contact_config: { consumption_rate: { data: { rate: 0.06 } } },
      },
      { config_name: 'summary', config_switch: true, display_config: {} },
      { config_name: 'hidden', config_switch: true, display_config: { is_invisible_to_user: true } },
      { config_name: 'off', config_switch: false, display_config: {} },
    ],
  }
  const models = parseCatalog(payload)
  assert.deepEqual(Object.keys(models), ['deepseek-v4.1-flash'])
  assert.equal(models['deepseek-v4.1-flash'].contextWindow, 350000)
  assert.equal(models['deepseek-v4.1-flash'].maxWindow, 1000000)
  assert.equal(models['deepseek-v4.1-flash'].multimodal, true)
  assert.equal(models['deepseek-v4.1-flash'].rate, 0.06)
})

test('parseTraeCallback 解析 refreshToken 与 userJwt 兜底', () => {
  const cb = parseTraeCallback('http://127.0.0.1:18080/authorize?refreshToken=rt&userInfo=%7B%22UserID%22%3A%221%22%7D')
  assert.equal(cb.ok, true)
  assert.equal(cb.refreshToken, 'rt')
  assert.equal(cb.userInfo.UserID, '1')
  const viaJwt = parseTraeCallback('http://127.0.0.1:18080/authorize?userJwt=%7B%22RefreshToken%22%3A%22rt2%22%2C%22Token%22%3A%22at2%22%7D')
  assert.equal(viaJwt.refreshToken, 'rt2')
  assert.equal(viaJwt.accessToken, 'at2')
  assert.equal(parseTraeCallback('http://127.0.0.1:18080/authorize?code=abc').authCodeFlow, true)
})

test('buildTraeLoginUrl 带齐参数', () => {
  const url = new URL(buildTraeLoginUrl({ machineId: 'm'.repeat(32), deviceId: 'd'.repeat(32), callbackUrl: 'http://127.0.0.1:18080/authorize' }))
  assert.equal(url.origin, 'https://www.trae.cn')
  assert.equal(url.searchParams.get('client_id'), 'en1oxy7wnw8j9n')
  assert.equal(url.searchParams.get('auth_callback_url'), 'http://127.0.0.1:18080/authorize')
  assert.equal(url.searchParams.get('login_trace_id').length, 16)
  assert.equal(url.searchParams.get('x_app_type'), 'stable')
})

test('repairToolPairing 丢弃未应答 call 与孤立 tool 结果', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } },
      { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'tool', tool_call_id: 'zz', content: 'orphan' },
  ]
  const out = repairToolPairing(messages)
  assert.equal(out.filter(m => m.role === 'tool').length, 1)
  assert.equal(out.find(m => m.role === 'assistant').tool_calls.length, 1)
  assert.equal(out.find(m => m.role === 'assistant').tool_calls[0].id, 'c1')
})

test('toOpenAiMessages 转换 DSH 消息形态', () => {
  const out = toOpenAiMessages([
    { id: '1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
    { id: '2', role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { id: '3', role: 'assistant', content: [
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'answer' },
      { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' },
    ] },
    { id: '4', role: 'tool', toolCallId: 'call_1', source: { kind: 'tool', callId: 'call_1' }, content: [{ type: 'text', text: '{"temp":20}' }] },
  ])
  assert.equal(out[0].role, 'system')
  assert.equal(out[1].role, 'user')
  assert.equal(out[2].role, 'assistant')
  assert.equal(out[2].content, 'answer')
  assert.equal(out[2].tool_calls[0].id, 'call_1')
  assert.equal(out[3].role, 'tool')
  assert.equal(out[3].tool_call_id, 'call_1')
})

test('TraeStore 多账号独立存储、按 uid 去重、可超过 5 个', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trae-test-'))
  try {
    const store = new TraeStore({ dataDir: dir }).load()
    for (let i = 0; i < 8; i += 1) {
      store.addAccount({ ...CREDENTIAL, uid: `100000000000000${i}`, access_token: `tok-${i}`, refresh_token: `rt-${i}`, nickname: `n${i}` })
    }
    assert.equal(store.internalAccounts().length, 8)
    assert.equal(new Set(store.internalAccounts().map(a => a.credential.access_token)).size, 8)
    assert.equal(new Set(store.internalAccounts().map(a => a.id)).size, 8)

    // 重新加载仍完整
    const reloaded = new TraeStore({ dataDir: dir }).load()
    assert.equal(reloaded.internalAccounts().length, 8)
    // 同 uid 更新不新增
    reloaded.addAccount({ ...CREDENTIAL, uid: '1000000000000000', access_token: 'tok-new' })
    assert.equal(reloaded.internalAccounts().length, 8)
    assert.equal(reloaded.internalAccounts()[0].credential.access_token, 'tok-new')
    // publicAccount 不泄漏 token
    const pub = JSON.stringify(reloaded.listAccounts())
    assert.ok(!pub.includes('tok-new'))
    assert.ok(!pub.includes('rt-1'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('mapUsage 扣减缓存、防负数', () => {
  assert.deepEqual(mapUsage({ prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 40, total_tokens: 105 }), {
    inputTokens: 60, outputTokens: 5, totalTokens: 105, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: 0,
  })
  assert.deepEqual(mapUsage(undefined), { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
})

test('积分倍率：display_contact_config 为 JSON 字符串时也能解析优惠价与原价', () => {
  const contact = JSON.stringify({
    consumption_rate: { data: { rate: '0.22' } },
    activity_discount: { data: { current: { consumption_rate: '0.11', before_consumption_rate: '0.22' } } },
  })
  const info = parseRateInfo({ display_contact_config: contact })
  assert.equal(info.rate, 0.11)
  assert.equal(info.rateBefore, 0.22)
  assert.equal(info.rateDiscount, 0.11)
  assert.equal(formatRateLabel({ ...info, rate: 0.11 }), 'x0.11(原价 x0.22)')
})

test('长上下文转录保留尾部最新工具结果与最新用户消息', () => {
  const messages = [
    { role: 'user', content: 'A'.repeat(16000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'Z'.repeat(20000) + 'TOOL_RESULT_TAIL_' },
    { role: 'user', content: 'USER_LATEST_TAIL' },
  ]
  const text = userTextForTurns(messages)
  assert.ok(text.includes('TOOL_RESULT_TAIL_'))
  assert.ok(text.includes('USER_LATEST_TAIL'))
  assert.ok(text.length <= 160000)
})

test('V5StreamState: 上游缺少 request_completion 时不能伪装成正常 stop', () => {
  const state = new V5StreamState()
  state.feed('output', { response: 'partial' })
  const chunks = state.finish()
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.match(finish.reason.failure.message, /request_completion/)
})

test('每次对话轮询轮换账号并持久化游标', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trae-test-'))
  try {
    const store = new TraeStore({ dataDir: dir }).load()
    for (let i = 0; i < 4; i += 1) {
      store.addAccount({ ...CREDENTIAL, uid: `u-${i}`, access_token: `tok-${i}` })
    }
    const accounts = new TraeAccounts({ store })
    const seen = []
    for (let i = 0; i < 8; i += 1) {
      const picked = accounts.roundRobin()
      assert.equal(picked.length, 4)
      seen.push(picked[0].uid)
      accounts.advanceCursor(picked[0])
    }
    assert.deepEqual(seen, ['u-0', 'u-1', 'u-2', 'u-3', 'u-0', 'u-1', 'u-2', 'u-3'])
    const reloaded = new TraeStore({ dataDir: dir }).load()
    assert.equal(reloaded.state.rotationCursor, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('账号备份恢复：合并去重、覆盖恢复、不泄漏凭据到公开视图', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trae-test-'))
  try {
    const store = new TraeStore({ dataDir: dir }).load()
    store.addAccount({ ...CREDENTIAL, uid: 'u-1', access_token: 'tok-1', refresh_token: 'rt-1', expires_at: 100 })
    const backup = {
      format: 'dsh-trae-backup',
      version: 1,
      accounts: [
        { credential: { ...CREDENTIAL, uid: 'u-1', access_token: 'tok-1-new', refresh_token: 'rt-1-new', expires_at: 999 }, uid: 'u-1', enabled: true },
        { credential: { ...CREDENTIAL, uid: 'u-2', access_token: 'tok-2', refresh_token: 'rt-2' }, uid: 'u-2', enabled: true },
      ],
      settings: { rotateEveryTurn: false },
    }
    const merged = store.restoreState(backup, { mode: 'merge' })
    assert.deepEqual({ added: merged.added, updated: merged.updated, total: merged.total }, { added: 1, updated: 1, total: 2 })
    assert.equal(store.internalAccounts().find(a => a.uid === 'u-1').credential.access_token, 'tok-1-new')
    assert.equal(store.state.settings.rotateEveryTurn, false)
    assert.ok(!JSON.stringify(store.listAccounts()).includes('rt-2'))
    const replaced = store.restoreState({ accounts: [backup.accounts[1]] }, { mode: 'replace' })
    assert.equal(replaced.total, 1)
    assert.equal(store.internalAccounts()[0].uid, 'u-2')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
