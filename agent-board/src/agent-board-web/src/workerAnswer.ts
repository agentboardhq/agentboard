export function workerAnswer(answer: string): string {
  let envelope: unknown
  try {
    envelope = JSON.parse(answer)
  } catch {
    return answer
  }

  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return answer
  const { outcome, question } = envelope as Record<string, unknown>
  if (typeof outcome !== 'string' || !['complete', 'needs_input', 'blocked', 'continue', 'clarification', 'permission', 'stop', 'failed', 'uncertain'].includes(outcome)) return answer
  // Empty questions must not erase the original answer; extra fields are never promoted to prose.
  if (typeof question !== 'string' || question.trim().length === 0) return answer
  return question
}
