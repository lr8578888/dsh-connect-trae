/**
 * 插件持久状态: 设置 + Trae 账号（含凭据）。
 *
 * 存储在 $DSH_HOME/dsh-trae/state.json，独立于任何其它插件。每个账号
 * 拥有自己的凭据副本与独立刷新流程，账号数量无上限。
 *
 * 文件含 refresh_token 等敏感数据，权限 0600，目录 0700。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export function resolveDataDir() {
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-trae')
}

export const DEFAULT_SETTINGS = Object.freeze({
  /** 新账号默认使用的 agent_type（lite / remote），可在账号级覆盖 */
  defaultAgentType: 'auto',
  /** 是否启用 Max 上下文模式（mode_type=2，仅对支持 max_mode 的模型） */
  maxMode: false,
  /** 每个模型的默认输出上限（0 = 用模型声明值） */
  defaultMaxTokens: 0,
  /** 失败时最多尝试的账号数 */
  maxAccountAttempts: 3,
  /** 每次对话自动轮换池内账号（关闭则优先复用最近使用的账号） */
  rotateEveryTurn: true,
})

export function emptyState() {
  return {
    settings: { ...DEFAULT_SETTINGS },
    accounts: [],
    /** model_id → { displayName, contextWindow, maxWindow, maxMode, multimodal, rate, agentType } */
    models: {},
    /** 模型目录上次拉取时间 */
    catalogUpdatedAt: 0,
    /** 轮换游标（账号数组下标，持久化以便重启后继续轮转） */
    rotationCursor: 0,
  }
}

export class TraeStore {
  constructor({ dataDir = resolveDataDir(), logger = console } = {}) {
    this.dataDir = dataDir
    this.logger = logger
    this.file = path.join(dataDir, 'state.json')
    this.state = emptyState()
  }

  load() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      const base = emptyState()
      base.settings = { ...base.settings, ...(parsed.settings ?? {}) }
      base.accounts = Array.isArray(parsed.accounts) ? parsed.accounts : []
      base.models = parsed.models && typeof parsed.models === 'object' ? parsed.models : {}
      base.catalogUpdatedAt = Number(parsed.catalogUpdatedAt) || 0
      base.rotationCursor = Number(parsed.rotationCursor) || 0
      this.state = base
    } catch {
      // 首次启动或文件损坏: 用默认值
    }
    return this
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
      const temp = path.join(this.dataDir, `.state-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`)
      fs.writeFileSync(temp, JSON.stringify(this.state, null, 2), { mode: 0o600 })
      fs.renameSync(temp, this.file)
      return true
    } catch (error) {
      this.logger.warn?.('dsh-trae: state save failed', error)
      return false
    }
  }

  // ── 账号 ──────────────────────────────────────────────────────────────

  listAccounts() {
    return this.state.accounts.map(account => publicAccount(account))
  }

  /** 含凭据的内部视图，仅 Host 使用。 */
  internalAccounts() {
    return this.state.accounts
  }

  getAccount(id) {
    return this.state.accounts.find(account => account.id === id)
  }

  addAccount(credential) {
    const uid = String(credential?.uid ?? '').trim()
    if (!uid) throw new Error('凭据缺少 uid')
    const existing = this.state.accounts.find(account => account.uid === uid)
    if (existing) {
      existing.credential = { ...(existing.credential ?? {}), ...credential, uid }
      existing.updatedAt = Date.now()
      existing.id = existing.id || accountIdFor(uid)
      existing.enabled = existing.enabled !== false
      this.save()
      return existing
    }
    const now = Date.now()
    const account = {
      id: accountIdFor(uid),
      uid,
      credential,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: 0,
      lastError: '',
      cooldownUntil: 0,
      agentType: '',
      stats: { requests: 0, failures: 0 },
    }
    this.state.accounts.push(account)
    this.save()
    return account
  }

  updateAccount(id, patch) {
    const account = this.getAccount(id)
    if (!account) return undefined
    Object.assign(account, patch, { updatedAt: Date.now() })
    this.save()
    return account
  }

  removeAccount(id) {
    const index = this.state.accounts.findIndex(account => account.id === id)
    if (index === -1) return false
    this.state.accounts.splice(index, 1)
    this.save()
    return true
  }

  /** 可调度的账号: 启用 + 未冷却。 */
  usableAccounts() {
    const now = Date.now()
    return this.state.accounts.filter(account => account.enabled !== false && (account.cooldownUntil ?? 0) <= now)
  }

  // ── 模型目录 ──────────────────────────────────────────────────────────

  /** 用备份数据恢复状态（合并或覆盖），返回导入统计。 */
  restoreState(payload, { mode = 'merge' } = {}) {
    const backup = payload?.data ?? payload
    if (!backup || typeof backup !== 'object') throw new Error('备份数据格式无效')
    const incoming = backup.accounts ?? backup.state?.accounts
    if (!Array.isArray(incoming)) throw new Error('备份中缺少 accounts 列表')
    const valid = incoming.filter(item => item && item.credential && String(item.credential.uid ?? item.uid ?? '').trim() && item.credential.access_token)
    if (valid.length === 0) throw new Error('备份中没有含 uid 与 access_token 的有效账号')

    let added = 0
    let updated = 0
    if (mode === 'replace') {
      this.state.accounts = []
      this.state.rotationCursor = 0
    }
    for (const item of valid) {
      const credential = { ...item.credential, uid: String(item.credential.uid ?? item.uid) }
      const existing = this.state.accounts.find(account => account.uid === credential.uid)
      if (existing) {
        // 合并时优先保留较新的凭据；显式恢复（replace）时以备份为准
        if (mode === 'replace' || (Number(credential.expires_at) || 0) >= (Number(existing.credential?.expires_at) || 0)) {
          existing.credential = { ...existing.credential, ...credential }
          existing.enabled = item.enabled !== false
          existing.cooldownUntil = mode === 'replace' ? Number(item.cooldownUntil) || 0 : existing.cooldownUntil ?? 0
          existing.lastError = mode === 'replace' ? String(item.lastError ?? '') : existing.lastError ?? ''
          existing.updatedAt = Date.now()
        }
        updated += 1
      } else {
        const now = Date.now()
        this.state.accounts.push({
          id: accountIdFor(credential.uid),
          uid: credential.uid,
          credential,
          enabled: item.enabled !== false,
          createdAt: Number(item.createdAt) || now,
          updatedAt: now,
          lastUsedAt: Number(item.lastUsedAt) || 0,
          lastError: mode === 'replace' ? String(item.lastError ?? '') : '',
          cooldownUntil: mode === 'replace' ? Number(item.cooldownUntil) || 0 : 0,
          agentType: String(item.agentType ?? ''),
          stats: item.stats && typeof item.stats === 'object'
            ? { requests: Number(item.stats.requests) || 0, failures: Number(item.stats.failures) || 0 }
            : { requests: 0, failures: 0 },
        })
        added += 1
      }
    }
    const settings = backup.settings ?? backup.state?.settings
    if (settings && typeof settings === 'object') {
      this.state.settings = { ...DEFAULT_SETTINGS, ...settings }
    }
    const models = backup.models ?? backup.state?.models
    if (mode === 'replace' && models && typeof models === 'object' && Object.keys(models).length > 0) {
      this.state.models = models
      this.state.catalogUpdatedAt = Number(backup.catalogUpdatedAt) || Date.now()
    }
    this.save()
    return { added, updated, total: this.state.accounts.length, mode }
  }

  setModels(models, now = Date.now()) {
    this.state.models = models ?? {}
    this.state.catalogUpdatedAt = now
    this.save()
  }

  models() {
    return this.state.models ?? {}
  }
}

export function accountIdFor(uid) {
  return `trae-${crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 8)}`
}

export function publicAccount(account) {
  const credential = account.credential ?? {}
  return {
    id: account.id,
    uid: account.uid,
    nickname: credential.nickname || credential.phone || credential.email || account.uid,
    phone: credential.phone ?? '',
    email: credential.email ?? '',
    enterpriseId: credential.enterprise_id ?? '',
    enabled: account.enabled !== false,
    createdAt: account.createdAt ?? 0,
    updatedAt: account.updatedAt ?? 0,
    lastUsedAt: account.lastUsedAt ?? 0,
    lastError: account.lastError ?? '',
    cooldownUntil: account.cooldownUntil ?? 0,
    expiresAt: Number(credential.expires_at) || 0,
    refreshable: Boolean(credential.refresh_token),
    agentType: account.agentType ?? '',
    stats: account.stats ?? { requests: 0, failures: 0 },
    deviceId: credential.device_id ?? '',
    machineId: credential.machine_id ?? '',
  }
}
