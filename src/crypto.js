/**
 * Trae CN 设备号派生 —— 这是规避 4011 的核心。
 *
 * 上游风控要求 X-Device-Id 是 15 位纯数字、X-Machine-Id 是 64 位 hex。
 * OAuth 登录拿到的 device_id/machine_id 是 32 位 hex，直接发会在 HTTP 200
 * 之后由 SSE 返回 error 4011（伪装成 "exceeded the rate limit"）。
 * 派生算法与 buddy-proxy v5_chat.cn_chat_device 一致，确定性、同账号稳定。
 */

import crypto from 'node:crypto'

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex')
}

export function uuid4() {
  return crypto.randomUUID()
}

/** 返回 [deviceId(15位数字), machineId(64hex)]。 */
export function cnChatDevice(uid, deviceId, machineId) {
  const uidText = String(uid ?? '').trim()
  let dev = String(deviceId ?? '').trim()
  if (!/^\d{15}$/.test(dev)) {
    const digest = sha256Hex(`trae-cn-device\0${dev}\0${uidText}`)
    dev = String(100000000000000n + (BigInt(`0x${digest.slice(0, 30)}`) % 900000000000000n))
  }
  let mid = String(machineId ?? '').trim()
  if (!/^[0-9a-fA-F]{64}$/.test(mid)) {
    mid = sha256Hex(`trae-cn-machine\0${mid}\0${uidText}`)
  } else {
    mid = mid.toLowerCase()
  }
  return [dev, mid]
}

export function randomMachineId() {
  return randomHex(16)
}

export function randomDeviceId() {
  return randomHex(16)
}
