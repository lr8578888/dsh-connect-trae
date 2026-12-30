/**
 * 模型目录：POST /api/ide/v1/get_detail_param（function=chat_v3），
 * 解析 config_info_list → { id, displayName, contextWindow, maxWindow, maxMode,
 * multimodal, rate, rateBefore, rateDiscount, configName }。
 *
 * 注意：display_contact_config 在上游返回的是 JSON 字符串，需先 JSON.parse。
 * 积分倍率位于 consumption_rate.data.rate；优惠价位于
 * activity_discount.data.current.consumption_rate，原价为 before_consumption_rate。
 */

import { TRAE_CATALOG_PATH, TRAE_HOST, catalogHeaders } from './v5.js'

const HIDDEN_NAMES = new Set(['summary', 'fast_apply', 'fast_apply_new', 'title_generation', 'input_optimization'])

function parseJsonMaybe(value) {
  if (value == null) return {}
  if (typeof value !== 'string') return typeof value === 'object' ? value : {}
  try { return JSON.parse(value) } catch { return {} }
}

function pickNumber(...values) {
  for (const value of values) {
    const number = Number(value)
    if (Number.isFinite(number) && number > 0) return number
  }
  return 0
}

/** 解析一条模型的积分倍率信息。 */
export function parseRateInfo(item) {
  const contact = parseJsonMaybe(item?.display_contact_config)
  const current = contact?.activity_discount?.data?.current ?? {}
  const offPeak = contact?.activity_discount?.data?.off_peak ?? {}
  const rate = pickNumber(
    current?.consumption_rate,
    contact?.consumption_rate?.data?.rate,
    current?.discount === 100 ? undefined : undefined,
  )
  const rateBefore = pickNumber(
    current?.before_consumption_rate,
    contact?.consumption_rate?.data?.rate,
  )
  const rateDiscount = pickNumber(
    current?.consumption_rate,
    offPeak?.after_consumption_rate,
  )
  return {
    rate: rate || rateBefore || 0,
    rateBefore,
    rateDiscount,
    offPeakRate: pickNumber(offPeak?.after_consumption_rate),
    hasDiscount: Boolean(contact?.activity_discount?.enable && current?.discount && Number(current.discount) < 100),
  }
}

export function parseCatalog(raw) {
  const list = raw?.Result?.config_info_list
    ?? raw?.raw?.config_info_list
    ?? raw?.config_info_list
    ?? raw?.Result?.raw?.config_info_list
    ?? []
  const models = {}
  for (const item of Array.isArray(list) ? list : []) {
    const configName = String(item?.config_name ?? item?.configName ?? '')
    if (!configName) continue
    const lower = configName.toLowerCase()
    if (lower.startsWith('custom_model') || HIDDEN_NAMES.has(lower)) continue
    if (item?.config_switch === false) continue
    // 顶层 is_invisible_to_user 是官方 IDE 的内部可见性标记；这里保留全部可用模型，
    // 避免已有会话引用的模型在目录刷新后消失，仅过滤配置占位/内部辅助模型。
    const display = parseJsonMaybe(item?.display_config)
    if (display?.is_invisible_to_user === true) continue
    if (display?.is_custom_model === true || display?.builder === true) continue
    const id = lower
    if (models[id]) continue
    const context = item?.context_window_tokens ?? item?.contextWindowTokens ?? {}
    const maxWindow = Number(context.max) || Number(context.dev) || 0
    const contextWindow = Number(context.dev) || maxWindow
    const rateInfo = parseRateInfo(item)
    models[id] = {
      id,
      configName,
      displayName: String(display?.display_name ?? display?.displayName ?? configName),
      contextWindow,
      maxWindow,
      maxMode: display?.max_mode === true || display?.maxMode === true,
      multimodal: display?.multimodal === true,
      ...rateInfo,
    }
  }
  return models
}

export function formatRateLabel(model) {
  if (!model) return ''
  const rate = Number(model.rate) || 0
  if (!rate) return ''
  const before = Number(model.rateBefore) || 0
  const discount = Number(model.rateDiscount) || 0
  const pieces = [`x${rate}`]
  if (before && before !== rate) {
    pieces.push(`(原价 x${before}`)
    if (discount && discount !== rate) pieces.push(`, 优惠 x${discount}`)
    pieces.push(')')
  }
  return pieces.join('')
}

export async function fetchCatalog(credential, { fetcher = fetch, signal } = {}) {
  const res = await fetcher(`${TRAE_HOST}${TRAE_CATALOG_PATH}`, {
    method: 'POST',
    headers: catalogHeaders(credential),
    body: JSON.stringify({ function: 'chat_v3', need_prompt: false, poly_prompt: false }),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`get_detail_param HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  const payload = await res.json()
  return parseCatalog(payload)
}
