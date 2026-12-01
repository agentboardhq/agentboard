const maxSummaryLength = 4000
const truncationSuffix = '\n[truncated]'

function boundText(text: string): string {
  return text.length > maxSummaryLength
    ? text.slice(0, maxSummaryLength - truncationSuffix.length) + truncationSuffix
    : text
}

export function workerEventSummary(kind: string, raw: string): string {
  if (kind !== 'commandExecution' && kind !== 'agentMessage') return boundText(raw)

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return boundText(raw)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return boundText(raw)
  }

  const event = parsed as Record<string, unknown>
  // An explicit allowlist avoids promoting metadata or nested tool payloads into summaries.
  const fields = kind === 'commandExecution'
    ? [event.command, event.aggregatedOutput]
    : [event.text]
  const selected = fields.filter((value): value is string =>
    typeof value === 'string' && value.trim().length > 0)
  // Preserve evidence when a recognized envelope has no usable display fields.
  return boundText(selected.length > 0 ? selected.join('\n') : raw)
}
