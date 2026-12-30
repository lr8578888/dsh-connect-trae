/**
 * 模型目录：POST /api/ide/v1/get_detail_param（function=chat_v3），
 * 解析 config_info_list → { id, displayName, contextWindow, maxWindow, maxMode, multimodal, rate, configName }。
 */

import { TRAE_CATALOG_PATH, TRAE_HOST, catalogHeaders } from './v5.js'

const HIDDEN_NAMES = new Set(['summary', 'fast_apply', 'fast_apply_new', 'title_generation', 'input_optimization'])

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
    const display = item?.display_config ?? item?.displayConfig ?? {}
    if (display?.is_invisible_to_user === true) continue
    if (display?.is_custom_model === true || display?.builder === true) continue
    const id = lower
    if (models[id]) continue
    const context = item?.context_window_tokens ?? item?.contextWindowTokens ?? {}
    const maxWindow = Number(context.max) || Number(context.dev) || 0
    const contextWindow = Number(context.dev) || maxWindow
    const rateRaw = item?.display_contact_config?.consumption_rate?.data?.rate
      ?? display?.consumption_rate?.data?.rate
    models[id] = {
      id,
      configName,
      displayName: String(display?.display_name ?? display?.displayName ?? configName),
      contextWindow,
      maxWindow,
      maxMode: display?.max_mode === true || display?.maxMode === true,
      multimodal: display?.multimodal === true,
      rate: Number(rateRaw) || 0,
    }
  }
  return models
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
