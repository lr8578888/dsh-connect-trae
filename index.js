/**
 * @local/dsh-trae —— Host 半身。
 *
 * 注册 DSH LLM provider `trae`，并提供 /api/dsh-trae Web API 管理账号。
 */

import fs from 'node:fs'
import path from 'node:path'
import { TraeStore, publicAccount, resolveDataDir } from './src/state.js'
import { TraeAccounts } from './src/accounts.js'
import { TraeAdapter, ROUTE_MAIN, ROUTE_LABEL } from './src/adapter.js'
import { startTraeLoginFlow } from './src/oauth.js'
import { rejectionFor } from './src/trust.js'
import { fetchCatalog } from './src/catalog.js'
import { cnChatDevice } from './src/crypto.js'
import { isReloading, packagePaths, selfReload } from './src/reload.js'

export const name = 'trae'
export const version = '0.5.0'
export const inject = ['llm', 'webServer']

const API_PREFIX = '/api/dsh-trae'

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const store = new TraeStore({ logger }).load()
  const accounts = new TraeAccounts({ store, logger })
  const adapter = new TraeAdapter({ store, accounts, logger })

  // 当前进行中的登录流程
  let pendingLogin = null

  const PKG = packagePaths(import.meta.url)

  /** 用磁盘上的新代码替换正在运行的实例（不重启 DSH）。 */
  async function reloadFromDisk() {
    if (isReloading()) throw new Error('a reload is already in progress')
    let result
    try {
      result = await selfReload(ctx, { logger, packageUrl: PKG.packageUrl, entryUrl: PKG.entryUrl })
    } catch (error) {
      result = { ok: false, error: `reload threw: ${error?.message ?? error}`, restored: false }
    }
    if (!result.ok) {
      globalThis[Symbol.for('dsh-trae.last-reload')] = { at: Date.now(), ok: false, error: result.error, restored: result.restored }
      console.error('dsh-trae: hot reload failed:', result.error)
    }
    if (result.ok) return result
    throw new Error(result.error)
  }

  // ── LLM provider 注册 ────────────────────────────────────────────────
  const settingsNs = ctx.fiber?.entry?.options?.id ?? name
  const registration = ctx.llm.registerAdapter([ROUTE_MAIN], adapter)
  ctx.llm.registerConfigurableProviders?.([{
    provider: ROUTE_MAIN,
    displayName: ROUTE_LABEL,
    settingsNs,
    settingsPath: [],
  }])
  ctx.llm.registerModelDiscovery?.(settingsNs, async (request, signal) => {
    try {
      await adapter.ensureCatalog({ force: true })
    } catch {}
    const models = adapter.modelCatalog()
    return Object.values(models).map(model => ({
      id: model.id,
      name: model.displayName || model.id,
      contextWindow: model.contextWindow,
      maxTokens: 32000,
      inputModalities: model.multimodal ? ['text', 'image'] : ['text'],
    }))
  })

  // ── Web API ──────────────────────────────────────────────────────────
  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer
    const handler = async (req, res) => {
      const rejection = rejectionFor(req)
      if (rejection !== undefined) {
        send(res, rejection, { error: 'forbidden' })
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname
        await route(req, res, sub)
      } catch (error) {
        logger.warn?.('dsh-trae api error', error)
        send(res, 500, { error: String(error?.message ?? error) })
      }
    }

    const route = async (req, res, sub) => {
      const method = req.method ?? 'GET'
      if (method === 'GET' && sub === '/status') {
        send(res, 200, {
          provider: ROUTE_MAIN,
          accounts: store.listAccounts(),
          settings: store.state.settings,
          models: Object.keys(store.models()).length,
          catalogUpdatedAt: store.state.catalogUpdatedAt,
          version,
          lastReload: globalThis[Symbol.for('dsh-trae.last-reload')] ?? null,
          pendingLogin: pendingLogin ? { loginUrl: pendingLogin.loginUrl, startedAt: pendingLogin.startedAt } : null,
        })
        return
      }
      if (method === 'POST' && sub === '/reload') {
        // 后台执行，先回 202，客户端不用等重载完成。
        send(res, 202, { ok: true, note: 'hot reload started' })
        setTimeout(() => {
          reloadFromDisk().catch(error => logger.warn?.(`dsh-trae: hot reload failed (${error?.message ?? error})`))
        }, 20)
        return
      }
      if (method === 'POST' && sub === '/login/start') {
        if (pendingLogin) {
          send(res, 200, { loginUrl: pendingLogin.loginUrl, reused: true })
          return
        }
        const flow = startTraeLoginFlow()
        const loginUrl = await flow.loginUrl
        pendingLogin = { flow, loginUrl, startedAt: Date.now() }
        flow.result.then(credential => {
          try { store.addAccount(credential) }
          catch (error) { logger.warn?.('dsh-trae login persist failed', error) }
        }).catch(error => {
          logger.warn?.('dsh-trae login failed', error)
        }).finally(() => {
          pendingLogin = null
        })
        send(res, 200, { loginUrl })
        return
      }
      if (method === 'POST' && sub === '/login/cancel') {
        pendingLogin?.flow?.close?.()
        pendingLogin = null
        send(res, 200, { ok: true })
        return
      }
      if (method === 'POST' && sub === '/account/remove') {
        const body = await readJson(req)
        send(res, 200, { ok: store.removeAccount(String(body.id ?? '')) })
        return
      }
      if (method === 'POST' && sub === '/account/toggle') {
        const body = await readJson(req)
        const account = store.getAccount(String(body.id ?? ''))
        if (!account) { send(res, 404, { error: 'account not found' }); return }
        store.updateAccount(account.id, { enabled: Boolean(body.enabled) })
        send(res, 200, { ok: true, account: publicAccount(account) })
        return
      }
      if (method === 'POST' && sub === '/account/refresh') {
        const body = await readJson(req)
        const account = body.id ? store.getAccount(String(body.id)) : undefined
        try {
          if (account) {
            await accounts.refreshAccount(account)
            send(res, 200, { ok: true, account: publicAccount(account) })
          } else {
            const results = await accounts.refreshAll()
            send(res, 200, { ok: true, results })
          }
        } catch (error) {
          send(res, 200, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }
      if (method === 'POST' && sub === '/catalog/refresh') {
        const account = accounts.candidates()[0] ?? store.internalAccounts()[0]
        if (!account) { send(res, 400, { error: 'no account' }); return }
        const credential = await accounts.resolveCredential(account)
        const models = await fetchCatalog(credential)
        store.setModels(models)
        send(res, 200, { ok: true, count: Object.keys(models).length, models })
        return
      }
      if (method === 'POST' && sub === '/settings') {
        const body = await readJson(req)
        const next = { ...store.state.settings }
        if (body.defaultAgentType === 'auto' || body.defaultAgentType === 'solo_agent_lite' || body.defaultAgentType === 'solo_agent_remote') next.defaultAgentType = body.defaultAgentType
        if (typeof body.maxMode === 'boolean') next.maxMode = body.maxMode
        if (typeof body.defaultMaxTokens === 'number') next.defaultMaxTokens = Math.max(0, Math.floor(body.defaultMaxTokens))
        if (typeof body.maxAccountAttempts === 'number') next.maxAccountAttempts = Math.min(20, Math.max(1, Math.floor(body.maxAccountAttempts)))
        if (typeof body.rotateEveryTurn === 'boolean') next.rotateEveryTurn = body.rotateEveryTurn
        store.state.settings = next
        store.save()
        send(res, 200, { ok: true, settings: next })
        return
      }
      if (method === 'GET' && sub === '/backup') {
        send(res, 200, {
          format: 'dsh-trae-backup',
          version: 1,
          exportedAt: Date.now(),
          provider: ROUTE_MAIN,
          accounts: store.internalAccounts(),
          settings: store.state.settings,
          models: store.models(),
          catalogUpdatedAt: store.state.catalogUpdatedAt,
        })
        return
      }
      if (method === 'POST' && sub === '/backup/restore') {
        const body = await readJson(req)
        const result = store.restoreState(body.data ?? body, { mode: body.mode === 'replace' ? 'replace' : 'merge' })
        send(res, 200, { ok: true, ...result, accounts: store.listAccounts() })
        return
      }
      if (method === 'GET' && sub === '/backup/list') {
        const backupDir = path.join(resolveDataDir(), 'backups')
        let files = []
        try {
          files = fs.readdirSync(backupDir)
            .filter(name => name.endsWith('.json'))
            .sort()
            .reverse()
            .map(name => {
              const stat = fs.statSync(path.join(backupDir, name))
              return { name, size: stat.size, mtime: stat.mtimeMs }
            })
        } catch {}
        send(res, 200, { files })
        return
      }
      if (method === 'POST' && sub === '/backup/export-file') {
        const backupDir = path.join(resolveDataDir(), 'backups')
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
        const file = path.join(backupDir, `trae-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
        const payload = {
          format: 'dsh-trae-backup',
          version: 1,
          exportedAt: Date.now(),
          provider: ROUTE_MAIN,
          accounts: store.internalAccounts(),
          settings: store.state.settings,
          models: store.models(),
          catalogUpdatedAt: store.state.catalogUpdatedAt,
        }
        fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 })
        send(res, 200, { ok: true, path: file, count: payload.accounts.length })
        return
      }
      if (method === 'POST' && sub === '/backup/import-file') {
        const body = await readJson(req)
        const source = String(body.path ?? '').trim()
        if (!source) { send(res, 400, { error: 'path required' }); return }
        const resolved = path.resolve(source)
        const backupDir = path.resolve(path.join(resolveDataDir(), 'backups'))
        if (!resolved.startsWith(backupDir + path.sep)) {
          send(res, 400, { error: '只能导入 backups 目录内的备份文件' })
          return
        }
        const raw = fs.readFileSync(resolved, 'utf8')
        const parsed = JSON.parse(raw)
        const result = store.restoreState(parsed, { mode: body.mode === 'replace' ? 'replace' : 'merge' })
        send(res, 200, { ok: true, ...result, accounts: store.listAccounts() })
        return
      }
      if (method === 'POST' && sub === '/account/import') {
        const body = await readJson(req)
        const text = String(body.credential ?? body.text ?? '').trim()
        if (!text) { send(res, 400, { error: 'credential required' }); return }
        let credential
        try { credential = JSON.parse(text) } catch { send(res, 400, { error: 'invalid JSON' }); return }
        if (!credential.uid || !credential.access_token) { send(res, 400, { error: '需要包含 uid 与 access_token' }); return }
        const account = store.addAccount(credential)
        send(res, 200, { ok: true, account: publicAccount(account) })
        return
      }
      if (method === 'POST' && sub === '/account/device') {
        const body = await readJson(req)
        const account = store.getAccount(String(body.id ?? ''))
        if (!account) { send(res, 404, { error: 'account not found' }); return }
        const [deviceId, machineId] = cnChatDevice(account.uid, account.credential?.device_id, account.credential?.machine_id)
        send(res, 200, { ok: true, deviceId, machineId })
        return
      }
      send(res, 404, { error: 'not found' })
    }

    scoped.effect(() => server.register({ kind: 'prefix', path: API_PREFIX, handler }), 'dsh-trae: api routes')
  })

  ctx.on?.('dispose', () => {
    pendingLogin?.flow?.close?.()
    pendingLogin = null
    try { registration?.() } catch {}
  })
}

function send(res, status, payload) {
  if (res.writableEnded) return
  const body = JSON.stringify(payload ?? null)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > 1_000_000) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) { resolve({}); return }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}
