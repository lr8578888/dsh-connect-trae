/**
 * 插件自热重载：用磁盘上的新代码替换正在运行的实例，无需重启 DSH。
 *
 * 与 DSH kernel 的 HMR 不同（HMR 对 profile 里 link: 的本地插件无法完成
 * module comparison，只会返回 restart-required），这里直接操作与
 * plugin-manager 相同的原语：
 *
 * 1. 快照当前运行时的 fibers 与配置；
 * 2. 用 Map.prototype 方法把本包模块从 Node ESM loadCache 里摘掉（Node 24
 *    的 LoadCache 子类实例 `instanceof Map` 为 false，但 Map.prototype 方法可用）；
 * 3. 通过 loader 重新 import 入口文件，让新源码重新求值；
 * 4. 销毁旧 fibers，按原配置重新注册替换模块，并重新挂上 loader entry；
 * 5. 失败时恢复缓存与旧注册。
 *
 * @module src/reload.js
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

let inFlight = null

/** 是否有一次重载正在进行。 */
export function isReloading() {
  return inFlight !== null
}

/**
 * 从任意模块 URL 找到所属安装包目录：向上查找最近的 package.json。
 * 不能用固定 `../`，因为从 index.js 调用时 `../` 会跑到包外。
 */
function findPackageDir(moduleUrl) {
  let dir = fileURLToPath(new URL('./', moduleUrl))
  for (let i = 0; i < 12; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`cannot locate package.json above ${moduleUrl}`)
}

/** 安装包目录，`file://` URL，末尾带斜杠。 */
export function packageUrlOf(entryModuleUrl) {
  return pathToFileURL(findPackageDir(entryModuleUrl) + path.sep).href
}

/** 入口文件（index.js）的绝对 `file://` URL。 */
export function entryUrlOf(entryModuleUrl) {
  return pathToFileURL(path.join(findPackageDir(entryModuleUrl), 'index.js')).href
}

/** loadCache 里属于本包的所有 key（大小写与 percent-encoding 归一化）。 */
export function packageCacheKeys(loadCache, packageUrl) {
  const base = decodeURIComponent(packageUrl).replace(/\/+$/, '').toLowerCase() + '/'
  const keys = []
  for (const key of loadCache.keys()) {
    if (typeof key !== 'string') continue
    let normalized
    try { normalized = decodeURIComponent(key).toLowerCase() } catch { normalized = key.toLowerCase() }
    if (normalized.startsWith(base)) keys.push(key)
  }
  return keys
}

/** 备份并移除本包的 ESM / CJS 模块缓存。 */
export function purgeCaches(internal, packageUrl) {
  const backup = { esm: new Map(), cjs: new Map() }
  const cache = internal?.loadCache
  if (cache !== null && cache !== undefined && typeof cache.keys === 'function'
    && typeof cache.get === 'function' && typeof cache.delete === 'function') {
    const read = key => {
      try { return Map.prototype.get.call(cache, key) } catch { try { return cache.get(key) } catch { return undefined } }
    }
    const drop = key => {
      try { Map.prototype.delete.call(cache, key); return } catch { /* not a real Map — fall through */ }
      try { cache.delete(key) } catch { /* best effort */ }
    }
    for (const key of packageCacheKeys(cache, packageUrl)) {
      backup.esm.set(key, read(key))
      drop(key)
    }
  }
  const require = createRequire(import.meta.url)
  for (const key of backup.esm.keys()) {
    try {
      const filePath = fileURLToPath(key)
      if (require.cache[filePath] !== undefined) {
        backup.cjs.set(filePath, require.cache[filePath])
        delete require.cache[filePath]
      }
    } catch {
      // 非 file: URL，无需处理 CJS 侧
    }
  }
  return backup
}

/** 把一次 purge 的备份放回（回滚路径）。 */
export function restoreCaches(internal, backup) {
  const cache = internal?.loadCache
  for (const [key, job] of backup.esm) {
    try { Map.prototype.set.call(cache, key, job) } catch { try { cache.set(key, job) } catch { /* best effort */ } }
  }
  const require = createRequire(import.meta.url)
  for (const [filePath, module] of backup.cjs) require.cache[filePath] = module
}

/**
 * 原地热重载调用方的插件实例。
 *
 * @param {object} ctx - apply 收到的上下文
 * @param {{logger?: object, packageUrl?: string, entryUrl?: string, expectedVersion?: string}} [options]
 * @returns {Promise<{ok: true, version: string, fibers: number} | {ok: false, error: string, restored: boolean}>}
 */
export function selfReload(ctx, options = {}) {
  if (inFlight !== null) return inFlight
  inFlight = (async () => {
    const logger = options.logger ?? console
    const packageUrl = options.packageUrl ?? packageUrlOf(import.meta.url)
    const entryUrl = options.entryUrl ?? entryUrlOf(import.meta.url)
    const loader = ctx.loader
    const registry = ctx.registry
    if (loader === undefined || registry === undefined) {
      return { ok: false, error: 'no loader/registry on this context', restored: false }
    }

    const previous = ctx.fiber?.runtime?.callback
    if (previous === undefined || previous === null) {
      return { ok: false, error: 'no runtime to reload (plugin was not registered the ordinary way)', restored: false }
    }
    const runtime = registry.get(previous)
    const fibers = [...(runtime?.fibers ?? [])].map(fiber => {
      const entry = fiber.entry?.fiber?.uid === fiber.uid ? fiber.entry : undefined
      return { fiber, entry, config: entry === undefined ? fiber._config : entry.options.config }
    })
    if (fibers.length === 0) {
      return { ok: false, error: 'runtime has no live fibers', restored: false }
    }

    const internal = loader.internal
    const backup = purgeCaches(internal, packageUrl)
    logger.info?.(`dsh-trae: hot reload purging ${backup.esm.size} cached module(s)`)

    const importFresh = async url => loader.unwrapExports(await loader.import(url, () => []))
    let replacement
    try {
      replacement = await importFresh(entryUrl)
      if (replacement === undefined || typeof replacement.apply !== 'function') {
        throw new Error('reloaded module does not export apply()')
      }
      if (replacement === previous) {
        replacement = await importFresh(`${entryUrl}?trae=${Date.now()}`)
        if (replacement === undefined || typeof replacement.apply !== 'function') {
          throw new Error('reloaded module does not export apply()')
        }
      }
      if (options.expectedVersion !== undefined && replacement.version !== options.expectedVersion) {
        throw new Error(`activation version mismatch: expected ${options.expectedVersion}, got ${String(replacement.version ?? '(missing)')}`)
      }
    } catch (error) {
      restoreCaches(internal, backup)
      return { ok: false, error: `re-import failed, old code still running (${error?.message ?? error})`, restored: true }
    }
    globalThis[Symbol.for('dsh-trae.last-reload')] = { at: Date.now(), purged: backup.esm.size }

    try {
      registry.delete(previous)
      await Promise.all(fibers.map(({ fiber }) => fiber.await()))
    } catch (error) {
      logger.warn?.(`dsh-trae: hot reload dispose reported ${error?.message ?? error}`)
    }

    try {
      const created = []
      for (const { fiber, entry, config } of fibers) {
        const registered = fiber.parent.registry.plugin(replacement, config)
        const fresh = registered.ctx.fiber
        if (entry !== undefined) {
          fresh.entry = entry
          entry.fiber = fresh
        }
        created.push(fresh)
      }
      await Promise.all(created.map(fiber => fiber.await()))
      logger.info?.(`dsh-trae: hot reload complete, ${created.length} fiber(s) re-registered`)
      return { ok: true, version: String(replacement.version ?? ''), fibers: created.length }
    } catch (error) {
      restoreCaches(internal, backup)
      try { registry.delete(replacement) } catch { /* 可能从未启动 */ }
      try {
        const restored = []
        for (const { fiber, entry, config } of fibers) {
          const registered = fiber.parent.registry.plugin(previous, config)
          const fresh = registered.ctx.fiber
          if (entry !== undefined) {
            fresh.entry = entry
            entry.fiber = fresh
          }
          restored.push(fresh)
        }
        await Promise.all(restored.map(fiber => fiber.await()))
        return { ok: false, error: `new code failed to start, previous version restored (${error?.message ?? error})`, restored: true }
      } catch (restoreError) {
        return {
          ok: false,
          error: `new code failed to start (${error?.message ?? error}); runtime restore failed too (${restoreError?.message ?? restoreError})`,
          restored: false,
        }
      }
    }
  })()
  return inFlight.finally(() => { inFlight = null })
}

/** 供入口使用的包路径常量。 */
export function packagePaths(entryModuleUrl) {
  const packageUrl = packageUrlOf(entryModuleUrl)
  const entryUrl = entryUrlOf(entryModuleUrl)
  return { packageUrl, entryUrl, packageDir: fileURLToPath(packageUrl) }
}

/** 监听包目录，源码变化时防抖触发重载（默认关闭，由调用方决定是否启用）。 */
export function watchPackage(packageDir, { onChange, logger = console, debounceMs = 600 } = {}) {
  let timer
  let paused = false
  let watcher
  try {
    watcher = fs.watch(packageDir, { recursive: true })
  } catch (error) {
    logger.warn?.(`dsh-trae: could not watch ${packageDir} (${error?.message ?? error})`)
    return () => {}
  }
  const schedule = () => {
    if (paused) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (paused) return
      onChange?.()
    }, debounceMs)
    timer.unref?.()
  }
  watcher.on('change', schedule)
  watcher.on('error', error => logger.warn?.(`dsh-trae: watcher error (${error?.message ?? error})`))
  return () => {
    paused = true
    clearTimeout(timer)
    try { watcher.close() } catch { /* already closed */ }
  }
}
