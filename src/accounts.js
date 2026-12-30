/**
 * 账号池：多账号存储、token 自动刷新、冷却与轮换。
 *
 * 设计要点：
 *   - 凭据存本插件自己的 state.json（$DSH_HOME/dsh-trae/state.json）；
 *   - 每个账号有独立的 access_token/refresh_token/machine_id/device_id，
 *     刷新只更新对应账号，互不覆盖；
 *   - 账号数量无上限。
 */

import { applyTraeRefresh, credentialExpiresAt, exchangeTraeRefreshToken, isRefreshable } from './oauth.js'

const REFRESH_LEAD_MS = 60 * 60 * 1000

export class TraeAccounts {
  constructor({ store, logger = console, fetcher = fetch }) {
    this.store = store
    this.logger = logger
    this.fetcher = fetcher
    this.refreshing = new Map()
  }

  list() {
    return this.store.internalAccounts()
  }

  usable() {
    return this.store.usableAccounts()
  }

  async refreshAccount(account) {
    if (!account) throw new Error('账号不存在')
    if (this.refreshing.has(account.id)) return this.refreshing.get(account.id)
    const task = this._refresh(account).finally(() => this.refreshing.delete(account.id))
    this.refreshing.set(account.id, task)
    return task
  }

  async _refresh(account) {
    const credential = account.credential ?? {}
    if (!isRefreshable(credential)) {
      throw new Error('账号没有 refresh_token，无法刷新')
    }
    const exchanged = await exchangeTraeRefreshToken(credential.refresh_token, { fetcher: this.fetcher })
    const updated = applyTraeRefresh(credential, exchanged)
    account.credential = updated
    account.lastError = ''
    account.updatedAt = Date.now()
    this.store.save()
    return account
  }

  /** 取可用凭据；过期或临近过期则先刷新。 */
  async resolveCredential(account) {
    const expiresAt = credentialExpiresAt(account.credential)
    if (expiresAt && expiresAt - Date.now() < REFRESH_LEAD_MS) {
      try {
        await this.refreshAccount(account)
      } catch (error) {
        account.lastError = String(error?.message ?? error)
        this.store.save()
        throw error
      }
    }
    return account.credential
  }

  async refreshAll() {
    const results = []
    for (const account of this.store.internalAccounts()) {
      if (!isRefreshable(account.credential)) continue
      try {
        await this.refreshAccount(account)
        results.push({ id: account.id, ok: true })
      } catch (error) {
        account.lastError = String(error?.message ?? error)
        this.store.save()
        results.push({ id: account.id, ok: false, error: account.lastError })
      }
    }
    return results
  }

  /** 轮换候选：启用 + 未冷却，按最近使用时间排序。 */
  candidates(excludeIds = new Set()) {
    const now = Date.now()
    return this.store.internalAccounts()
      .filter(account => account.enabled !== false)
      .filter(account => !excludeIds.has(account.id))
      .filter(account => (account.cooldownUntil ?? 0) <= now)
      .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))
  }

  /**
   * 每次对话按轮询游标选一个账号，保证池内每个账号依次被使用；
   * 游标随内部账号数组推进，不依赖 lastUsedAt（并发/时钟偏差下更稳定）。
   */
  roundRobin(excludeIds = new Set()) {
    const now = Date.now()
    const all = this.store.internalAccounts()
    if (all.length === 0) return []
    const start = ((this.store.state.rotationCursor ?? 0) % all.length + all.length) % all.length
    const ordered = []
    for (let offset = 0; offset < all.length; offset += 1) {
      const account = all[(start + offset) % all.length]
      if (account.enabled === false || excludeIds.has(account.id)) continue
      if ((account.cooldownUntil ?? 0) > now) continue
      ordered.push(account)
    }
    return ordered
  }

  /** 提交本次使用的游标位置（紧随已选账号之后），并持久化。 */
  advanceCursor(account) {
    const all = this.store.internalAccounts()
    const index = all.findIndex(item => item.id === account?.id)
    if (index >= 0) {
      this.store.state.rotationCursor = (index + 1) % all.length
      this.store.save()
    }
  }

  markUsed(account) {
    account.lastUsedAt = Date.now()
    account.stats = { requests: (account.stats?.requests ?? 0) + 1, failures: account.stats?.failures ?? 0 }
    this.store.save()
  }

  markFailure(account, { cooldownMs = 0, error = '' } = {}) {
    account.lastError = error
    account.stats = { requests: account.stats?.requests ?? 0, failures: (account.stats?.failures ?? 0) + 1 }
    if (cooldownMs > 0) account.cooldownUntil = Date.now() + cooldownMs
    this.store.save()
  }

  clearCooldown(account) {
    account.cooldownUntil = 0
    account.lastError = ''
    this.store.save()
  }
}
