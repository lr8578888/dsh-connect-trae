/**
 * 实测冒烟：用真实 Trae 凭据跑本插件的 adapter。
 *   TRAE_SMOKE_CREDENTIAL=/path/to/cred.json node tests/smoke.mjs
 * cred.json 为单账号凭据 JSON（{ uid, access_token, refresh_token, machine_id, device_id }）。
 * 状态写到临时目录，不读写任何其它插件的数据。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { TraeStore } from '../src/state.js'
import { TraeAccounts } from '../src/accounts.js'
import { TraeAdapter } from '../src/adapter.js'

const file = process.env.TRAE_SMOKE_CREDENTIAL
if (!file) {
  console.error('请设置 TRAE_SMOKE_CREDENTIAL 指向单账号凭据 JSON 文件')
  process.exit(1)
}
let credential = JSON.parse(fs.readFileSync(file, 'utf8'))
if (typeof credential === 'string') credential = JSON.parse(credential)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trae-smoke-'))
const store = new TraeStore({ dataDir: dir }).load()
store.addAccount(credential)
const accounts = new TraeAccounts({ store, logger: console })
const adapter = new TraeAdapter({ store, accounts, logger: console })

console.log('uid', credential.uid, 'models', (await adapter.listModels('trae-cn')).length)

const chunks = []
const options = {
  provider: 'trae-cn',
  model: 'deepseek-v4.1-flash',
  messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Reply with exactly: pong' }] }],
}
for await (const chunk of adapter.stream(options)) {
  chunks.push(chunk)
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') console.log(JSON.stringify(chunk))
  else process.stdout.write(chunk.text)
}
console.log('\nchunks', chunks.length, 'last', JSON.stringify(chunks.at(-1)))

// 工具调用冒烟
const chunks2 = []
const options2 = {
  provider: 'trae-cn',
  model: 'deepseek-v4.1-flash',
  messages: [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '北京天气怎么样？请调用 get_weather 工具。' }] }],
  tools: [{ name: 'get_weather', description: '查询城市天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
}
for await (const chunk of adapter.stream(options2)) {
  chunks2.push(chunk)
  if (chunk.type === 'tool-call-delta' || chunk.type === 'block-end' || chunk.type === 'finish') console.log('TOOL', JSON.stringify(chunk))
}
console.log('tool chunks', chunks2.length)

fs.rmSync(dir, { recursive: true, force: true })
