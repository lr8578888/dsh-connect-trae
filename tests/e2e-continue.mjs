/**
 * 真实凭据端到端验证：多步工具调用 + 原生上下文续轮。
 *
 * 用假 fetch 包住真实 fetch，记录每一步发往 v5/generate 的请求体，
 * 验证第二步起走 context_id + history_id_list 的 tool_results 续轮，
 * 且模型能连续调用工具直到给出最终文本。
 *
 * 用法：TRAE_E2E_CREDENTIAL=~/.dsh/dsh-trae/smoke-cred.json node tests/e2e-continue.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TraeStore } from '../src/state.js'
import { TraeAccounts } from '../src/accounts.js'
import { TraeAdapter } from '../src/adapter.js'

const credPath = process.env.TRAE_E2E_CREDENTIAL
if (!credPath) { console.error('set TRAE_E2E_CREDENTIAL'); process.exit(1) }
const credential = JSON.parse(fs.readFileSync(credPath, 'utf8'))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trae-e2e-'))
const store = new TraeStore({ dataDir: dir, logger: { warn() {} } }).load()
store.addAccount(credential)
const accounts = new TraeAccounts({ store, logger: { warn() {} } })

const log = []
const fetcher = async (url, init) => {
  const body = JSON.parse(init.body)
  log.push({
    context_id: body.context_id,
    history_ids: body.history_id_list?.length ?? 0,
    input: Object.keys(body.input ?? {}),
    run_context: Boolean(body.run_context),
    toolResults: body.input?.tool_results?.results?.map(r => r.tool_call_id),
    userText: body.input?.user_message?.messages?.[0]?.text_content?.slice(0, 60),
  })
  return fetch(url, init)
}

const adapter = new TraeAdapter({ store, accounts, logger: { warn() {}, info() {} }, fetcher })
const tools = [
  { name: 'bash', description: 'Run a bash command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
]
const sessionId = `e2e-${Date.now()}`
let messages = [{ id: 'm0', role: 'user', content: [{ type: 'text', text: 'Run `echo STEP1` with the bash tool, then run `echo STEP2` with the bash tool, then reply with exactly the two outputs joined by a comma. Do not stop before both commands have run.' }] }]

let finalText = ''
for (let step = 0; step < 6; step += 1) {
  let assistant = { id: `a${step}`, role: 'assistant', content: [] }
  const calls = []
  let text = ''
  for await (const chunk of adapter.stream({ provider: 'trae-cn', model: 'deepseek-v4.1-flash-1214', messages, tools, sessionId })) {
    if (chunk.type === 'text-delta') { text += chunk.text; assistant.content.push({ type: 'text', text: chunk.text }) }
    else if (chunk.type === 'tool-call-delta') calls.push({ id: chunk.id, name: chunk.name, arguments: chunk.argumentsDelta })
    else if (chunk.type === 'finish') {
      console.log(`step ${step} finish`, chunk.reason.kind, chunk.reason.failure ? JSON.stringify(chunk.reason.failure).slice(0, 120) : '')
      if (chunk.reason.kind === 'error') { console.error('ERROR', JSON.stringify(chunk.reason.failure)); process.exit(1) }
    }
  }
  for (const c of calls) assistant.content.push({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments })
  messages = [...messages, assistant]
  if (text.trim()) finalText = text
  if (calls.length === 0) { console.log('final text:', JSON.stringify(text.slice(0, 200))); break }
  for (const c of calls) {
    const args = JSON.parse(c.arguments || '{}')
    const output = args.command === 'echo STEP1' ? 'STEP1' : args.command === 'echo STEP2' ? 'STEP2' : `ran ${args.command}`
    messages = [...messages, { id: `t${step}-${c.id}`, role: 'tool', toolCallId: c.id, content: [{ type: 'text', text: output }] }]
  }
}
console.log('requests:', JSON.stringify(log, null, 1))
console.log('finalText:', JSON.stringify(finalText))
fs.rmSync(dir, { recursive: true, force: true })
