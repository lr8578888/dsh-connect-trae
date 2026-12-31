/**
 * 适配器集成测试（不联网，用假 fetch 模拟 v5 SSE）。
 *
 * 覆盖：
 *   - 同一 DSH session 内 tool 结果走 v5 原生 tool_results 续轮（带 context_id + history_id_list）；
 *   - 新用户消息走 user_message 续轮（不带 run_context）；
 *   - 只有 reasoning 的退化 stop 会自动续写，不会伪装成任务完成；
 *   - 续轮 4001 时丢弃缓存、回退到完整 transcript 重开。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { TraeStore } from '../src/state.js'
import { TraeAccounts } from '../src/accounts.js'
import { TraeAdapter } from '../src/adapter.js'

const CRED = {
  access_token: 'tok',
  refresh_token: 'rt',
  uid: 'u-1',
  machine_id: 'a'.repeat(32),
  device_id: 'b'.repeat(32),
  expires_at: Date.now() + 24 * 60 * 60 * 1000,
}

const TOOLS = [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } }]
const USER = [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'list files' }] }]

function sseResponse(events) {
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function makeAdapter(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trae-adapter-'))
  const store = new TraeStore({ dataDir: dir, logger: { warn() {} } }).load()
  store.addAccount({ ...CRED })
  const accounts = new TraeAccounts({ store, logger: { warn() {} } })
  const requests = []
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    return handler(body, requests.length)
  }
  const adapter = new TraeAdapter({ store, accounts, logger: { warn() {}, info() {} }, fetcher })
  return { adapter, requests, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

async function collect(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

test('同一 session 内 tool 结果走 v5 原生 tool_results 续轮', async () => {
  const { adapter, requests, cleanup } = makeAdapter((body, n) => {
    if (n === 1) {
      return sseResponse([
        ['context_config', { context_id: 'ctx_1' }],
        ['history', { history: { history_id: 'h1', conversation_id: 'conv1', agent_run_id: 'run1', session_id: 'sess1' } }],
        ['output_text_delta', { delta: 'Let me check.' }],
        ['tool_call_delta', { index: 0, tool_call_id: 'call_1', tool_name: 'bash', arguments_delta: '{"command":"ls"}' }],
        ['token_usage', { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ])
    }
    return sseResponse([
      ['history', { history: { history_id: 'h2', conversation_id: 'conv1', agent_run_id: 'run1', session_id: 'sess1' } }],
      ['output_text_delta', { delta: 'done' }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ])
  })
  try {
    const opts = { provider: 'trae-cn', model: 'deepseek-v4.1-flash-1214', messages: USER, tools: TOOLS, sessionId: 'S1' }
    const first = await collect(adapter, opts)
    assert.equal(first.find(c => c.type === 'finish').reason.kind, 'tool-calls')
    assert.ok(first.some(c => c.type === 'tool-call-delta' && c.name === 'bash'))
    // 首次请求是 fresh：带 run_context，无 context_id
    assert.ok(requests[0].run_context)
    assert.equal(requests[0].context_id, undefined)

    const messages2 = [
      ...USER,
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }] },
      { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'README.md' }] },
    ]
    const second = await collect(adapter, { ...opts, messages: messages2 })
    assert.equal(second.find(c => c.type === 'finish').reason.kind, 'stop')
    // 续轮：带 context_id + history_id_list，input 是 tool_results，且不带 run_context
    assert.equal(requests[1].context_id, 'ctx_1')
    assert.deepEqual(requests[1].history_id_list, ['h1'])
    assert.equal(requests[1].run_context, undefined)
    assert.equal(requests[1].input.tool_results.results[0].tool_call_id, 'call_1')
    assert.equal(requests[1].input.tool_results.results[0].content, 'README.md')
    assert.equal(requests[1].input.tool_results.results[0].status, 'success')
    assert.equal(requests[1].input.user_message, undefined)
  } finally {
    cleanup()
  }
})

test('同一 session 的新用户消息走 user_message 续轮（不带 run_context）', async () => {
  const { adapter, requests, cleanup } = makeAdapter((body, n) => {
    if (n === 1) {
      return sseResponse([
        ['context_config', { context_id: 'ctx_2' }],
        ['history', { history: { history_id: 'h1', conversation_id: 'conv2', agent_run_id: 'run2', session_id: 'sess2' } }],
        ['output_text_delta', { delta: 'OK' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }
    return sseResponse([
      ['history', { history: { history_id: 'h2', conversation_id: 'conv2', agent_run_id: 'run2', session_id: 'sess2' } }],
      ['output_text_delta', { delta: 'ZEBRA' }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ])
  })
  try {
    const opts = { provider: 'trae-cn', model: 'deepseek-v4.1-flash-1214', tools: TOOLS, sessionId: 'S2' }
    await collect(adapter, { ...opts, messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Remember ZEBRA' }] }] })
    const messages2 = [
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Remember ZEBRA' }] },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
      { id: 'm2', role: 'user', content: [{ type: 'text', text: 'What word?' }] },
    ]
    const chunks = await collect(adapter, { ...opts, messages: messages2 })
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'ZEBRA'))
    assert.equal(requests[1].context_id, 'ctx_2')
    assert.equal(requests[1].run_context, undefined)
    assert.equal(requests[1].input.user_message.messages[0].text_content, 'What word?')
  } finally {
    cleanup()
  }
})

test('只有 reasoning 的退化 stop 自动续写，不伪装成完成', async () => {
  const { adapter, requests, cleanup } = makeAdapter((body, n) => {
    if (n === 1) {
      return sseResponse([
        ['context_config', { context_id: 'ctx_3' }],
        ['history', { history: { history_id: 'h1', conversation_id: 'conv3', agent_run_id: 'run3', session_id: 'sess3' } }],
        ['reasoning_delta', { delta: 'Let me run some commands.' }],
        ['request_completion', { status: 'completed', finish_reason: 'stop' }],
      ])
    }
    return sseResponse([
      ['history', { history: { history_id: 'h2', conversation_id: 'conv3', agent_run_id: 'run3', session_id: 'sess3' } }],
      ['tool_call_delta', { index: 0, tool_call_id: 'call_9', tool_name: 'bash', arguments_delta: '{"command":"ls"}' }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])
  })
  try {
    const chunks = await collect(adapter, { provider: 'trae-cn', model: 'deepseek-v4.1-flash-1214', messages: USER, tools: TOOLS, sessionId: 'S3' })
    assert.equal(requests.length, 2)
    // 续写是 user_message 续轮，内容为 Continue
    assert.equal(requests[1].context_id, 'ctx_3')
    assert.equal(requests[1].run_context, undefined)
    assert.match(requests[1].input.user_message.messages[0].text_content, /Continue/)
    assert.equal(chunks.find(c => c.type === 'finish').reason.kind, 'tool-calls')
  } finally {
    cleanup()
  }
})

test('退化 stop 连续无法恢复时报 EMPTY_RESPONSE 而不是 stop', async () => {
  const { adapter, cleanup } = makeAdapter(() => sseResponse([
    ['context_config', { context_id: 'ctx_4' }],
    ['history', { history: { history_id: 'h1', conversation_id: 'conv4', agent_run_id: 'run4', session_id: 'sess4' } }],
    ['reasoning_delta', { delta: 'thinking only' }],
    ['request_completion', { status: 'completed', finish_reason: 'stop' }],
  ]))
  try {
    const chunks = await collect(adapter, { provider: 'trae-cn', model: 'deepseek-v4.1-flash-1214', messages: USER, tools: TOOLS, sessionId: 'S4' })
    const finish = chunks.find(c => c.type === 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'EMPTY_RESPONSE')
  } finally {
    cleanup()
  }
})

test('续轮上下文失效（4001）时丢弃缓存并用完整 transcript 重开', async () => {
  const { adapter, requests, cleanup } = makeAdapter((body, n) => {
    if (n === 1) {
      return sseResponse([
        ['context_config', { context_id: 'ctx_5' }],
        ['history', { history: { history_id: 'h1', conversation_id: 'conv5', agent_run_id: 'run5', session_id: 'sess5' } }],
        ['output_text_delta', { delta: 'Let me check.' }],
        ['tool_call_delta', { index: 0, tool_call_id: 'call_1', tool_name: 'bash', arguments_delta: '{"command":"ls"}' }],
        ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
      ])
    }
    if (n === 2) return new Response('{"code":4001,"message":"invalid request"}', { status: 400 })
    return sseResponse([
      ['context_config', { context_id: 'ctx_5b' }],
      ['history', { history: { history_id: 'h9', conversation_id: 'conv5b', agent_run_id: 'run5b', session_id: 'sess5b' } }],
      ['output_text_delta', { delta: 'recovered' }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ])
  })
  try {
    const opts = { provider: 'trae-cn', model: 'deepseek-v4.1-flash-1214', messages: USER, tools: TOOLS, sessionId: 'S5' }
    await collect(adapter, opts)
    const messages2 = [
      ...USER,
      { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }] },
      { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'README.md' }] },
    ]
    const chunks = await collect(adapter, { ...opts, messages: messages2 })
    assert.equal(requests[1].context_id, 'ctx_5')
    // 回退：fresh 请求，带 run_context 与 transcript
    assert.ok(requests[2].run_context)
    assert.equal(requests[2].context_id, undefined)
    assert.match(requests[2].input.user_message.messages[0].text_content, /README\.md/)
    assert.equal(chunks.find(c => c.type === 'finish').reason.kind, 'stop')
  } finally {
    cleanup()
  }
})
