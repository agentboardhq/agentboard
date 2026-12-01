// Keep receipts separate from the HTTP contract: browser clients still need the full task,
// while repeated lease renewals should not echo an unchanged brief into an agent's context.
const receiptFields = [
  'id', 'state', 'storedState', 'version', 'updatedAt',
  'assignee', 'lastAssignee', 'leaseExpiresAt', 'closedBy', 'closedAt',
  'principal', 'assignedBy', 'givesWork', 'accepted', 'notice', 'warnings', 'blockedReason', 'pathConflicts',
]

// Only compact mutation diagnostics become optional. A null authority, lease or nested
// user value still carries meaning; full responses and summary reads keep their contract.
function compactDiagnostics(receipt, isTask) {
  return Object.fromEntries(Object.entries(receipt).filter(([key, value]) =>
    value !== null || (key !== 'notice' && !(isTask && key === 'blockedReason'))))
}

export function taskReceipt(task, responseMode = 'compact') {
  if (responseMode === 'full') return task
  // A malformed success must not be dressed up as a valid receipt. Leave diagnostic data intact.
  if (!task || typeof task !== 'object' || Array.isArray(task) || !Number.isInteger(task.id) || typeof task.state !== 'string') return task
  const receipt = Object.fromEntries(receiptFields.filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]]))
  return responseMode === 'compact' ? compactDiagnostics(receipt, true) : receipt
}
// Omission is explicit: an idempotent create may return a newer record than the submitted brief.
// Keep server metadata (including new authorization fields) rather than reconstructing it from input.
export function contentReceipt(value, responseMode = 'compact') {
  if (responseMode === 'full' || !value || typeof value !== 'object' || Array.isArray(value)) return value
  if (!Number.isInteger(value.id) && typeof value.path !== 'string') return value
  const omitted = ['body', 'markdown', 'rendered', 'note', 'meta', 'snapshot', ...(value.questionId ? ['text'] : []), ...(responseMode === 'summary' ? [] : ['title'])]
  const result = Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.includes(key) && key !== 'references'))
  if (value.question) {
    result.question = {decisionMaker:value.question.decisionMaker,optionCount:value.question.options?.length ?? value.question.optionCount,
      recommendedOptionId:value.question.recommendedOptionId,taskId:value.question.taskId}
  }
  result.omittedFields = [...new Set([...(value.omittedFields ?? []), ...omitted.filter(key => Object.hasOwn(value, key))])]
  if(value.question) result.omittedFields = [...new Set([...result.omittedFields,'question.options','question.recommendationReason'])]
  if (Array.isArray(value.references)) {
    result.referenceCount = value.references.length
    result.unresolvedReferences = value.references.filter(ref => ref.exists !== true)
    result.omittedFields.push('references')
  }
  // Content receipts also serve messages/wiki/questions. Do not treat an unknown
  // blockedReason field on those families as a task diagnostic.
  const isTask = Number.isInteger(value.id) && typeof value.state === 'string' && typeof value.storedState === 'string'
  return responseMode === 'compact' ? compactDiagnostics(result, isTask) : result
}

export function pageSummary(page, responseMode = 'full') {
  if (responseMode !== 'summary' || !Array.isArray(page?.items)) return page
  return { ...page, items: page.items.map(item => contentReceipt(item, 'summary')) }
}
