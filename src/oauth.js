/**
 * TRAE CN 网页 OAuth 登录 + token 刷新。
 *
 * 流程：
 *   1. 生成本地 32-hex machine_id/device_id；
 *   2. 打开 ${consoleHost}/authorization?...&auth_callback_url=http://127.0.0.1:<port>/authorize；
 *   3. 本地 http server 接住 /authorize 回调，解析 refreshToken / userJwt；
 *   4. 用 refreshToken 调 ExchangeToken 换 access_token，再调 GetUserInfo 取 uid/昵称。
 */

import http from 'node:http'
import {
  APP_ID,
  CALLBACK_PORT,
  CLIENT_ID,
  LOGIN_IDE_VERSION,
  LOGIN_PLUGIN_VERSION,
  TRAE_CONSOLE_HOST,
  TRAE_EXCHANGE_PATH,
  TRAE_OAUTH_HOST,
  TRAE_USER_INFO_PATH,
} from './v5.js'
import { randomDeviceId, randomMachineId, sha256Hex } from './crypto.js'

const LOGIN_TIMEOUT_MS = 600000

export function machineTraceId(machineId, deviceId) {
  const text = `${machineId ?? ''}${deviceId ?? ''}`
  return sha256Hex(text).slice(0, 16)
}

export function buildTraeLoginUrl({ machineId, deviceId, callbackUrl, state = '' }) {
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: LOGIN_PLUGIN_VERSION,
    auth_type: 'local',
    client_id: CLIENT_ID,
    redirect: '0',
    login_trace_id: machineTraceId(machineId, deviceId),
    auth_callback_url: callbackUrl,
    machine_id: machineId,
    device_id: deviceId,
    x_device_id: deviceId,
    x_machine_id: machineId,
    x_device_brand: 'PC',
    x_device_type: 'PC',
    x_os_version: '1.0',
    x_app_version: LOGIN_IDE_VERSION,
    x_app_type: 'stable',
  })
  if (state) params.set('state', state)
  return `${TRAE_CONSOLE_HOST}/authorization?${params.toString()}`
}

function parseJsonLoose(value) {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try { return JSON.parse(trimmed) } catch { return trimmed }
}

export function parseTraeCallback(rawUrl) {
  let url
  try { url = new URL(rawUrl, 'http://127.0.0.1') } catch { return { ok: false, reason: 'bad-url' } }
  const query = url.searchParams
  const userInfo = parseJsonLoose(query.get('userInfo'))
  const userJwt = parseJsonLoose(query.get('userJwt'))
  let refreshToken = query.get('refreshToken') ?? ''
  if (!refreshToken && userJwt && typeof userJwt === 'object') refreshToken = userJwt.RefreshToken ?? userJwt.refreshToken ?? ''
  const accessToken = (userJwt && typeof userJwt === 'object' ? userJwt.Token ?? userJwt.token ?? '' : '') || query.get('accessToken') || ''
  const code = query.get('code') ?? ''
  const authCodeInfo = parseJsonLoose(query.get('authCodeInfo'))
  if (!refreshToken && !accessToken && code) return { ok: false, authCodeFlow: true, reason: 'pkce-code-only' }
  if (!refreshToken && !accessToken) return { ok: false, reason: 'no-token' }
  return { ok: true, refreshToken, accessToken, code, authCodeInfo, userInfo: userInfo && typeof userInfo === 'object' ? userInfo : undefined, userJwt: userJwt && typeof userJwt === 'object' ? userJwt : undefined }
}

export function traeOAuthHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `Trae/${LOGIN_IDE_VERSION}`,
    ...extra,
  }
}

function parseTraeExchangeResponse(payload) {
  const result = payload?.Result ?? payload?.result ?? payload?.data?.Result ?? payload?.data ?? payload ?? {}
  const token = result.Token ?? result.token ?? result.AccessToken ?? result.accessToken ?? ''
  const refreshToken = result.RefreshToken ?? result.refreshToken ?? ''
  const expiresAtRaw = result.TokenExpireAt ?? result.expiresAt ?? result.expires_at
  let expiresAt = 0
  if (expiresAtRaw != null && expiresAtRaw !== '') {
    const numeric = Number(expiresAtRaw)
    if (Number.isFinite(numeric) && numeric > 0) expiresAt = numeric < 1e12 ? numeric * 1000 : numeric
    else {
      const parsed = Date.parse(String(expiresAtRaw))
      if (Number.isFinite(parsed)) expiresAt = parsed
    }
  }
  if (!expiresAt) {
    const duration = Number(result.TokenExpireDuration ?? result.expiresIn ?? result.expires_in)
    if (Number.isFinite(duration) && duration > 0) expiresAt = Date.now() + duration * (duration < 1e9 ? 1000 : 1)
  }
  if (!expiresAt && token) {
    const exp = jwtExp(token)
    if (exp) expiresAt = exp
  }
  return { token, refreshToken, expiresAt }
}

function jwtExp(token) {
  try {
    const part = String(token).split('.')[1]
    if (!part) return 0
    const payload = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    return Number(payload?.exp) ? Number(payload.exp) * 1000 : 0
  } catch {
    return 0
  }
}

function parseTraeUserInfo(payload) {
  const result = payload?.Result ?? payload?.result ?? payload?.data?.Result ?? payload?.data ?? payload ?? {}
  const uid = String(result.UserID ?? result.userId ?? result.uid ?? '')
  return {
    uid,
    nickname: result.ScreenName ?? result.nickname ?? result.name ?? '',
    phone: result.NonPlainTextMobile ?? result.phone ?? '',
    email: result.NonPlainTextEmail ?? result.email ?? '',
    enterpriseId: result.EnterpriseID ?? result.enterpriseId ?? '',
  }
}

export async function exchangeTraeRefreshToken(refreshToken, { fetcher = fetch, now = Date.now } = {}) {
  const res = await fetcher(`${TRAE_OAUTH_HOST}${TRAE_EXCHANGE_PATH}`, {
    method: 'POST',
    headers: traeOAuthHeaders(),
    body: JSON.stringify({ ClientID: CLIENT_ID, RefreshToken: refreshToken, ClientSecret: '-', UserID: '' }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const error = new Error(`ExchangeToken HTTP ${res.status}: ${text.slice(0, 200)}`)
    error.status = res.status
    error.refreshTokenInvalid = res.status === 401 || res.status === 403
    throw error
  }
  const payload = await res.json()
  const parsed = parseTraeExchangeResponse(payload)
  if (!parsed.token) {
    const error = new Error('ExchangeToken 响应缺少 Token')
    error.refreshTokenInvalid = true
    throw error
  }
  if (!parsed.expiresAt) parsed.expiresAt = now() + 3600 * 1000
  return parsed
}

export async function fetchTraeUserInfo(accessToken, { fetcher = fetch } = {}) {
  const res = await fetcher(`${TRAE_OAUTH_HOST}${TRAE_USER_INFO_PATH}`, {
    method: 'POST',
    headers: traeOAuthHeaders({ 'X-Cloudide-Token': accessToken }),
    body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: LOGIN_IDE_VERSION }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`GetUserInfo HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  const payload = await res.json()
  return parseTraeUserInfo(payload)
}

export async function exchangeTraeCallback(callback, { machineId, deviceId, now = Date.now, fetcher = fetch } = {}) {
  let accessToken = callback.accessToken
  let refreshToken = callback.refreshToken
  let expiresAt = accessToken ? (jwtExp(accessToken) || now() + 3600 * 1000) : 0
  if (refreshToken) {
    const exchanged = await exchangeTraeRefreshToken(refreshToken, { fetcher, now })
    accessToken = exchanged.token
    refreshToken = exchanged.refreshToken || refreshToken
    expiresAt = exchanged.expiresAt
  }
  if (!accessToken) throw new Error('登录回调缺少 access_token')
  let info = { uid: '', nickname: '', phone: '', email: '', enterpriseId: '' }
  try {
    info = await fetchTraeUserInfo(accessToken, { fetcher })
  } catch {
    info = {
      uid: String(callback.userInfo?.UserID ?? callback.userInfo?.user_id ?? callback.userJwt?.UserID ?? ''),
      nickname: String(callback.userInfo?.ScreenName ?? ''),
      phone: String(callback.userInfo?.NonPlainTextMobile ?? ''),
      email: String(callback.userInfo?.NonPlainTextEmail ?? ''),
      enterpriseId: String(callback.userInfo?.EnterpriseID ?? ''),
    }
  }
  if (!info.uid) throw new Error('无法解析 Trae 用户信息（uid 为空）')
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: String(expiresAt || now() + 3600 * 1000),
    uid: info.uid,
    nickname: info.nickname || info.phone || info.uid,
    phone: info.phone,
    email: info.email,
    machine_id: machineId,
    device_id: deviceId,
    enterprise_id: info.enterpriseId,
  }
}

export function applyTraeRefresh(previous, exchanged, now = Date.now()) {
  return {
    ...previous,
    access_token: exchanged.token,
    refresh_token: exchanged.refreshToken || previous.refresh_token,
    expires_at: String(exchanged.expiresAt || now + 3600 * 1000),
  }
}

export function credentialExpiresAt(credential) {
  const raw = credential?.expires_at
  if (raw == null || raw === '') {
    return jwtExp(credential?.access_token) || 0
  }
  const numeric = Number(raw)
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric
  const parsed = Date.parse(String(raw))
  return Number.isFinite(parsed) ? parsed : (jwtExp(credential?.access_token) || 0)
}

export function isRefreshable(credential) {
  return Boolean(credential?.refresh_token)
}

export function displayNickname(credential, fallbackId = '') {
  return credential?.phone || credential?.email || credential?.nickname || credential?.uid || fallbackId
}

/**
 * 启动一次网页登录：起本地回调 server，返回 { loginUrl, result, close }。
 * result 在收到回调并换完 token 后 resolve 为 credential。
 */
export function startTraeLoginFlow({ port = CALLBACK_PORT, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const machineId = randomMachineId()
  const deviceId = randomDeviceId()
  let resolveResult
  let rejectResult
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
  result.catch(() => {})

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/authorize') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      const callback = parseTraeCallback(url.toString())
      if (!callback.ok) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<html><body><h3>登录回调解析失败: ${callback.reason}</h3><p>请回到 DSH 设置页重试。</p></body></html>`)
        rejectResult(new Error(`登录回调解析失败: ${callback.reason}`))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><h3>登录成功，可以关闭本页返回 DSH。</h3></body></html>')
      const credential = await exchangeTraeCallback(callback, { machineId, deviceId })
      resolveResult(credential)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`login failed: ${error?.message ?? error}`)
      rejectResult(error)
    } finally {
      setTimeout(() => { try { server.close() } catch {} }, 500)
    }
  })

  const started = new Promise((resolve, reject) => {
    const listen = (wanted, allowFallback) => {
      const onError = error => {
        if (allowFallback && (error?.code === 'EADDRINUSE' || error?.code === 'EACCES')) {
          listen(0, false)
          return
        }
        reject(error)
      }
      server.once('error', onError)
      server.listen(wanted, '127.0.0.1', () => {
        server.removeListener('error', onError)
        const actualPort = server.address().port
        const callbackUrl = `http://127.0.0.1:${actualPort}/authorize`
        resolve({ callbackUrl, loginUrl: buildTraeLoginUrl({ machineId, deviceId, callbackUrl }) })
      })
    }
    listen(port, true)
  })

  const timer = setTimeout(() => {
    rejectResult(new Error('登录超时'))
    try { server.close() } catch {}
  }, timeoutMs)
  timer.unref?.()

  result.finally(() => clearTimeout(timer)).catch(() => {})

  return {
    loginUrl: started.then(info => info.loginUrl),
    result,
    close: () => { clearTimeout(timer); try { server.close() } catch {} },
  }
}
