/**
 * v5 原生会话上下文缓存。
 *
 * v5/generate 无状态：每次请求要么带完整 transcript 重新开新上下文（贵且容易丢目标），
 * 要么用 context_id + history_id_list 续轮。这里按 DSH sessionId + 模型缓存续轮所需状态，
 * 让「模型调工具 → 客户端执行 → 把 tool_results 送回同一上下文」成为原生往返。
 */

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000
const MAX_ENTRIES = 64

export class TraeV5Sessions {
  constructor({ ttlMs = DEFAULT_TTL_MS, maxEntries = MAX_ENTRIES } = {}) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
    this.entries = new Map()
  }

  get(key) {
    if (!key) return undefined
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    // LRU: 重新插入以刷新顺序
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  put(key, value) {
    if (!key) return value
    const entry = { ...value, updatedAt: Date.now() }
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      this.entries.delete(oldest)
    }
    return entry
  }

  delete(key) {
    if (key) this.entries.delete(key)
  }

  clear() {
    this.entries.clear()
  }

  get size() {
    return this.entries.size
  }
}
