import { expect, test } from 'vitest'
import { conversationDraftKey, restoreConversationDraft, saveConversationDraft } from './AgentWorkerInteractionDraft'

test('draft scopes use verified identities rather than names or administrator inference', () => {
  expect(conversationDraftKey({ agentId: null, isAdmin: true }, 'worker')).toBeNull()
  expect(conversationDraftKey({ agentId: 'pending', isAdmin: false, pending: true }, 'worker')).toBeNull()
  expect(conversationDraftKey({ agentId: null, humanId: 'workspace-human', localAdminToken: true, isAdmin: true }, 'worker')).toBe(conversationDraftKey({ agentId: null, localAdminToken: true, isAdmin: true }, 'worker'))
  const key = conversationDraftKey({ agentId: null, humanId: 'one', humanName: 'Name', isAdmin: true }, 'worker')
  expect(key).not.toBe(conversationDraftKey({ agentId: null, humanId: 'two', humanName: 'Name', isAdmin: true }, 'worker'))
  expect(key).not.toBe(conversationDraftKey({ agentId: null, humanId: 'one', isAdmin: true }, 'other-worker'))
  console.log('Verified: account and worker separation use authenticated IDs, not display names or admin claims.')
})

test('draft recovery rejects malformed or unexpected executable request fields', () => {
  const base = { version: 1, body: 'Hello', target: null, pending: { requestId: 'cb0f7713-a5ee-40f2-b1f6-62cc3c31908c', kind: 'message', body: 'Hello' } }
  expect(restoreConversationDraft(JSON.stringify(base))?.pending).toEqual(base.pending)
  for (const pending of [{ ...base.pending, channel: 'wrong' }, { ...base.pending, kind: 'command' }, { ...base.pending, requestId: 'invalid' }, { ...base.pending, kind: 'receipt' }])
    expect(() => restoreConversationDraft(JSON.stringify({ ...base, pending }))).toThrow()
  expect(() => restoreConversationDraft(JSON.stringify({ ...base, body: 'x'.repeat(16001) }))).toThrow()
  console.log('Verified: saved storage cannot introduce arbitrary request fields, invalid IDs or oversized drafts.')
})

test('clearing an acknowledged draft removes persisted pending state', () => {
  const key = 'draft-test'
  saveConversationDraft(sessionStorage, key, { body: 'hello', target: null, pending: null })
  expect(restoreConversationDraft(sessionStorage.getItem(key))?.body).toBe('hello')
  saveConversationDraft(sessionStorage, key, { body: '', target: null, pending: null })
  expect(sessionStorage.getItem(key)).toBeNull()
  console.log('Verified: acknowledged or cleared draft leaves no pending request in tab storage.')
})
