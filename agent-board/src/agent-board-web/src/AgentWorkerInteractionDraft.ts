import type { WhoAmI } from './api'
import type { WorkerControlDraft } from './WorkerActivityFeed'

export type ConversationEntry = { requestId: string; kind: string; body: string; taskId?: number | null; runId?: string | null; replyTo?: number | null; action?: string | null; receiptState?: string | null; resultState?: string | null }
export type ConversationDraft = { body: string; target: WorkerControlDraft | null; pending: ConversationEntry | null }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const action = (s: unknown) => s === 'answer' || s === 'steer' || s === 'stop' || s === 'accept-review'
const text = (s: unknown) => typeof s === 'string' && s.length <= 16000

export function conversationDraftKey(caller: WhoAmI, worker: string): string | null {
  if (caller.pending) return null
  const principal = caller.localAdminToken ? 'operator' : caller.agentId ? 'agent:' + caller.agentId : caller.humanId ? 'human:' + caller.humanId : null
  // sessionStorage is origin- and tab-scoped. Never key by a token, a display name or guessed admin identity.
  return principal ? 'worker-conversation-draft:v1:' + JSON.stringify([principal, worker]) : null
}

export function restoreConversationDraft(raw: string | null): ConversationDraft | null {
  if (!raw) return null
  if (raw.length > 70000) throw Error('Oversized draft')
  const value = JSON.parse(raw)
  if (!value || value.version !== 1 || !text(value.body)) throw Error('Invalid draft')
  const target = value.target
  if (target !== null && (!target || target.transport !== 'conversation' || !positive(target.messageId) || !positive(target.taskId) ||
    !uuid.test(target.runId ?? '') || !action(target.action) || !['run', 'clarification', 'review'].includes(target.mode) || target.channel !== '' || !text(target.body))) throw Error('Invalid draft target')
  const pending = value.pending
  if (pending !== null && (!pending || !uuid.test(pending.requestId ?? '') || !text(pending.body) ||
    !['message', 'command'].includes(pending.kind) || Object.keys(pending).some(key => !['requestId', 'kind', 'body', 'taskId', 'runId', 'replyTo', 'action'].includes(key)) ||
    (pending.kind === 'command' && (!positive(pending.taskId) || !positive(pending.replyTo) || !uuid.test(pending.runId ?? '') || !action(pending.action))) ||
    (pending.kind === 'message' && Object.keys(pending).some(key => !['requestId', 'kind', 'body'].includes(key))))) throw Error('Invalid pending request')
  return { body: value.body, target, pending }
}

export function saveConversationDraft(storage: Storage, key: string, draft: ConversationDraft) {
  if (!draft.body && !draft.target && !draft.pending) storage.removeItem(key)
  else storage.setItem(key, JSON.stringify({ version: 1, ...draft }))
}
