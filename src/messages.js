/**
 * 把 DSH 的 GenerateOptions.messages 转成 OpenAI 风格消息（供 v5 转写使用）。
 *
 * DSH 的消息形态：
 *   { id, role, content: ContentBlock[], source, toolCallId?, isError? }
 * 内容块：
 *   { type:'text', text }
 *   { type:'reasoning', text }
 *   { type:'image', attachment }
 *   { type:'tool-call', id, name, arguments }   (arguments 为 JSON 字符串)
 *   { type:'tool-addition' | 'tool-removal', toolName }
 */

export function contentBlocksOf(content) {
  if (content == null) return []
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}

export function textOfBlocks(content) {
  return contentBlocksOf(content)
    .map(block => {
      if (block?.type === 'text') return String(block.text ?? '')
      if (block?.type === 'image') return '[image attached]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

export function toOpenAiMessages(messages) {
  const out = []
  for (const message of messages ?? []) {
    const role = String(message?.role ?? '').toLowerCase()
    const blocks = contentBlocksOf(message?.content)
    if (role === 'tool') {
      const callId = message?.toolCallId ?? message?.source?.callId ?? ''
      const entry = { role: 'tool', tool_call_id: callId, content: textOfBlocks(blocks) }
      if (message?.isError === true) entry.is_error = true
      out.push(entry)
      continue
    }
    if (role === 'assistant') {
      const text = textOfBlocks(blocks)
      const toolCalls = blocks
        .filter(block => block?.type === 'tool-call')
        .map(block => ({
          id: block.id ?? '',
          type: 'function',
          function: { name: block.name ?? '', arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}) },
        }))
      const entry = { role: 'assistant', content: text }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      out.push(entry)
      continue
    }
    // system / developer / user
    out.push({ role: role === 'system' ? 'system' : role === 'developer' ? 'developer' : 'user', content: textOfBlocks(blocks) })
  }
  return out
}

/** 修补未配对的 tool_call / tool 结果，避免上游校验失败。 */
export function repairToolPairing(messages) {
  const list = [...messages]
  const answered = new Set()
  for (const message of list) {
    if (message.role === 'tool' && message.tool_call_id) answered.add(message.tool_call_id)
  }
  const declared = new Set()
  for (const message of list) {
    for (const call of message.tool_calls ?? []) {
      if (callName(call) && call.id) declared.add(call.id)
    }
  }
  return list
    .map(message => {
      if (message.role !== 'assistant' || !message.tool_calls) return message
      const kept = message.tool_calls.filter(call => callName(call) && call.id && answered.has(call.id))
      if (kept.length === message.tool_calls.length) return message
      return { ...message, tool_calls: kept }
    })
    .filter(message => message.role !== 'tool' || declared.has(message.tool_call_id))
    .filter(message => !(message.role === 'assistant' && message.tool_calls && message.tool_calls.length === 0 && !message.content))
}

function callName(call) {
  return String(call?.function?.name ?? call?.name ?? '')
}
