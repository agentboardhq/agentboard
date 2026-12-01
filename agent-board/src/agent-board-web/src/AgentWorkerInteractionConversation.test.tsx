import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { AgentWorkerConversation, receiptLabel, reviewAccepted, questionAnswered, questionSuperseded } from './AgentWorkerInteractionConversation'
import { workerHubChanged } from './workerHub'

afterEach(() => { cleanup(); sessionStorage.clear() })
const caller = { agentId: null, localAdminToken: true, isAdmin: true }
const entry = (id: number, body: string) => ({ id, principal: 'operator', createdAt: new Date().toISOString(), entry: { requestId: 'request-' + id, kind: 'message', body } })
const page = (items = [entry(10, 'Saved context')], hasMore = false, nextCursor: string | null = '10') => ({ items, hasMore, nextCursor })

test('only an exact worker acceptance receipt replaces the result review action', async () => {
  const result = { ...entry(20, 'Review this'), principal: 'agent:worker', entry: { ...entry(20, 'Review this').entry, kind: 'result', resultState: 'review', taskId: 7, runId: 'run' } }
  const command = { ...entry(21, 'Verified'), entry: { ...entry(21, 'Verified').entry, kind: 'command', action: 'accept-review', replyTo: 20, taskId: 7, runId: 'run' } }
  const receipt = { ...entry(22, 'Accepted'), principal: 'agent:worker', entry: { ...entry(22, 'Accepted').entry, kind: 'receipt', receiptState: 'review-accepted', replyTo: 21, taskId: 7, runId: 'run' } }
  for (const wrong of [{ ...receipt, principal: 'operator' }, { ...receipt, id: 19 },
    { ...receipt, entry: { ...receipt.entry, runId: 'other' } },
    { ...receipt, entry: { ...receipt.entry, taskId: 8 } },
    { ...receipt, entry: { ...receipt.entry, replyTo: 19 } },
    { ...receipt, entry: { ...receipt.entry, receiptState: 'refused' } }])
    expect(reviewAccepted(result, [result, command, wrong], 'worker')).toBe(false)
  expect(reviewAccepted(result, [result, receipt], 'worker')).toBe(false)
  const api = vi.fn(async (path: string) => path === '/whoami' ? caller : { items: [result, command, receipt], hasMore: false, nextCursor: '22' })
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('Review accepted by worker')
  expect(screen.queryByRole('button', { name: 'Record review acceptance' })).toBeNull()
  console.log('Verified: exact authenticated acceptance replaces the review action; unrelated, refused or incomplete evidence does not.')
})

test('review acceptance requires a separate explained send targeting the worker result', async () => {
  const result = { ...entry(20, 'Ready for review'), principal: 'agent:worker', entry: { requestId: 'result', kind: 'result', body: 'Ready for review', resultState: 'review', taskId: 7, runId: 'c21944b4-7a53-46a7-b597-7463b526df26' } }
  const api = vi.fn(async (path: string, options?: RequestInit) => path === '/whoami' ? caller : options ? { ...entry(21, ''), entry: JSON.parse(String(options.body)) } : { items: [result], hasMore: false, nextCursor: '20' })
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Record review acceptance' }))
  expect(api.mock.calls.some(call => call[1])).toBe(false)
  expect((screen.getByRole('button', { name: 'Send review acceptance' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Message to worker'), { target: { value: 'Reviewed diff and tests; integrated changes.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send review acceptance' }))
  await screen.findByText('Saved on board · awaiting worker acknowledgment')
  expect(JSON.parse(String(api.mock.calls.find(call => call[1])![1]!.body))).toMatchObject({ action: 'accept-review', replyTo: 20, taskId: 7, runId: result.entry.runId })
  console.log('Verified: review acceptance is a separate explained send tied to the authenticated result, not automatic task completion.')
})

test('unreadable drafts can be explicitly discarded without sending or removing other workers drafts', async () => {
  const key = 'worker-conversation-draft:v1:["operator","worker"]'
  const other = 'worker-conversation-draft:v1:["operator","other"]'
  sessionStorage.setItem(key, '{broken')
  sessionStorage.setItem(other, 'other draft')
  const api = vi.fn(async (path: string) => path === '/whoami' ? caller : page())
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  const discard = await screen.findByRole('button', { name: 'Discard unreadable local draft' })
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).disabled).toBe(true)
  expect(screen.getByText(/It may contain an unconfirmed send/)).toBeTruthy()
  expect(sessionStorage.getItem(key)).toBe('{broken')
  fireEvent.click(discard)
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).disabled).toBe(false)
  expect(sessionStorage.getItem(key)).toBeNull()
  expect(sessionStorage.getItem(other)).toBe('other draft')
  expect(api.mock.calls.every(call => call.length === 1)).toBe(true)
  console.log('Verified: explicit corrupt-draft recovery restores composition without replay or cross-worker deletion.')
})

test('uncertain sends retry the identical conversation request and never write a project message', async () => {
  let fail = true
  const api = vi.fn(async (_path: string, options?: RequestInit) => {
    if (_path === '/whoami') return caller
    if (!options) return page()
    if (fail) { fail = false; throw Error('response lost') }
    return { ...entry(11, ''), entry: JSON.parse(String(options.body)) }
  })
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('Saved context')
  fireEvent.change(screen.getByLabelText('Message to worker'), { target: { value: 'Please review this' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await screen.findByRole('button', { name: 'Retry same message' })
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Retry same message' }))
  await screen.findByText('Please review this')
  const writes = api.mock.calls.filter(call => call[1])
  expect(writes).toHaveLength(2)
  expect(writes[0]).toEqual(writes[1])
  expect(writes[0][0]).toBe('/agents/worker/worker-conversation')
  console.log('Verified: lost responses retain exact request identity and cannot leak into project messages.')
})

test('conversation controls send structured exact targets without slash commands', async () => {
  const api = vi.fn(async (_path: string, options?: RequestInit) => _path === '/whoami' ? caller : options ? { ...entry(11, ''), entry: JSON.parse(String(options.body)) } : page())
  render(<AgentWorkerConversation api={api as Api} agentId="worker" controlRequest={{ sequence: 1, transport: 'conversation', action: 'stop', messageId: 8, taskId: 42, runId: 'run-uuid', mode: 'run', channel: '', body: '' }} />)
  await screen.findByRole('button', { name: 'Send stop request' })
  expect(api.mock.calls.some(call => call[1])).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Send stop request' }))
  await screen.findByText('Stop requested')
  const payload = JSON.parse(String(api.mock.calls.find(call => call[1])![1]!.body))
  expect(payload).toMatchObject({ kind: 'command', action: 'stop', replyTo: 8, taskId: 42, runId: 'run-uuid', body: '' })
  expect(payload.channel).toBeUndefined()
  expect(screen.getByText('Saved on board · awaiting worker acknowledgment')).toBeTruthy()
  console.log('Verified: preparing is not sending; saved stop is not confirmed termination.')
})

test('reconnect drains missed entries while older history retains its independent cursor', async () => {
  const api = vi.fn(async (path: string) => path === '/whoami' ? caller : path.includes('after=10') ? page([entry(11, 'Missed one')], true, '11') : path.includes('after=11') ? page([entry(12, 'Missed two')], false, '12') : path.includes('before=10') ? page([entry(9, 'Older context')], false, '9') : page(undefined, true))
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('Saved context')
  act(() => workerHubChanged(api as Api, 'Live'))
  await screen.findByText('Missed two')
  fireEvent.click(screen.getByRole('button', { name: 'Older messages' }))
  await screen.findByText('Older context')
  expect(screen.getByText('Missed one')).toBeTruthy()
  expect(api.mock.calls.some(call => call[0].includes('before=10'))).toBe(true)
  console.log('Verified: reconnect catches intermediate events without moving the older-history cursor.')
})

test('receipts require the worker principal and exact command task and run', () => {
  const command = { ...entry(8, 'Stop'), entry: { ...entry(8, '').entry, kind: 'command', taskId: 42, runId: 'run' } }
  const receipt = { ...entry(9, 'Stopped'), principal: 'agent:worker', entry: { ...entry(9, '').entry, kind: 'receipt', replyTo: 8, taskId: 42, runId: 'run', receiptState: 'stop-requested' } }
  expect(receiptLabel(command, [{ ...receipt, principal: 'operator' }], 'worker')).toContain('awaiting worker')
  expect(receiptLabel(command, [{ ...receipt, entry: { ...receipt.entry, runId: 'other' } }], 'worker')).toContain('awaiting worker')
  expect(receiptLabel(command, [receipt], 'worker')).toContain('awaiting termination')
  console.log('Verified: authorship and correlation distinguish a worker receipt from ordinary prose.')
})

test('changing authenticated API identity discards drafts and late responses from the previous session', async () => {
  let resolve!: (value: ReturnType<typeof page>) => void
  const oldApi = vi.fn((path: string) => path === '/whoami' ? Promise.resolve(caller) : new Promise<ReturnType<typeof page>>(done => { resolve = done }))
  const newApi = vi.fn(async (path: string) => path === '/whoami' ? { agentId: 'new-user', isAdmin: false } : page([entry(20, 'New session')]))
  const view = render(<AgentWorkerConversation api={oldApi as Api} agentId="worker" />)
  fireEvent.change(screen.getByLabelText('Message to worker'), { target: { value: 'Old draft' } })
  view.rerender(<AgentWorkerConversation api={newApi as Api} agentId="worker" />)
  await screen.findByText('New session')
  await act(async () => resolve(page([entry(10, 'Old session')])))
  expect(screen.queryByText('Old session')).toBeNull()
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('')
  console.log('Verified: drafts and late history cannot cross authenticated API identities.')
})

test('legacy channel targets cannot become conversation commands', async () => {
  const api = vi.fn(async (path: string) => path === '/whoami' ? caller : page())
  render(<AgentWorkerConversation api={api as Api} agentId="worker" controlRequest={{ sequence: 1, messageId: 8, taskId: 42, mode: 'run', channel: 'engineering', body: '/stop' }} />)
  await screen.findByText('Saved context')
  expect(screen.queryByRole('button', { name: 'Send stop request' })).toBeNull()
  expect(api.mock.calls.every(call => call.length === 1)).toBe(true)
  console.log('Verified: channel message IDs cannot be reused as separate conversation controls.')
})

test('refresh restores a pending request without resending and explicit retry preserves its identity', async () => {
  const api = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/whoami') return caller
    if (options) throw Error('lost response')
    return page()
  })
  const view = render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('Saved context')
  fireEvent.change(screen.getByLabelText('Message to worker'), { target: { value: 'Keep my draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await screen.findByRole('button', { name: 'Retry same message' })
  const first = api.mock.calls.find(call => call[1])
  view.unmount()
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText(/Restored this tab’s draft/)
  expect(api.mock.calls.filter(call => call[1])).toHaveLength(1)
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('Keep my draft')
  fireEvent.click(screen.getByRole('button', { name: 'Retry same message' }))
  await screen.findByText(/Send not confirmed/)
  expect(api.mock.calls.filter(call => call[1])[1]).toEqual(first)
  console.log('Verified: refreshing does not dispatch; explicit retry uses the persisted request and target unchanged.')
})

test('long history stays bounded and live arrivals do not displace the older page being read', async () => {
  const api = vi.fn(async (path: string) => {
    if (path === '/whoami') return caller
    if (path.includes('before=101')) return page([entry(100, 'Older boundary')], true, '100')
    if (path.includes('after=600')) return page([entry(601, 'Live arrival')], false, '601')
    return page(Array.from({ length: 600 }, (_, n) => entry(n + 1, 'History ' + (n + 1))), true, '1')
  })
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('History 600')
  expect(screen.getAllByRole('article')).toHaveLength(500)
  expect(screen.queryByText('History 100')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Older messages' }))
  await screen.findByText('Older boundary')
  act(() => workerHubChanged(api as Api, 'Live'))
  await screen.findByRole('button', { name: 'New messages · return to latest' })
  expect(screen.getByText('Older boundary')).toBeTruthy()
  expect(screen.queryByText('Live arrival')).toBeNull()
  expect(screen.getAllByRole('article')).toHaveLength(500)
  console.log('Verified: a bounded history window keeps its own boundary and live arrivals do not displace older reading.')
})


test('returning to latest ignores an older history request that finishes late', async () => {
  let resolveOlder!: (value: ReturnType<typeof page>) => void
  const api = vi.fn((path: string) => {
    if (path === '/whoami') return Promise.resolve(caller)
    if (path.includes('before=')) return new Promise<ReturnType<typeof page>>(resolve => { resolveOlder = resolve })
    return Promise.resolve(page([entry(10, 'Latest context')], true, '10'))
  })
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('Latest context')
  fireEvent.click(screen.getByRole('button', { name: 'Older messages' }))
  fireEvent.click(screen.getByRole('button', { name: 'Return to latest' }))
  await screen.findByText('Latest context')
  await act(async () => resolveOlder(page([entry(1, 'Obsolete older result')], false, '1')))
  expect(screen.queryByText('Obsolete older result')).toBeNull()
  expect(screen.getByText('Latest context')).toBeTruthy()
  console.log('Verified: late older-page responses cannot replace the current live history window.')
})


test('confirmed cancellation requires a later structured result from the exact worker run', () => {
  const command = {...entry(8, 'Stop'), entry:{...entry(8,'').entry,kind:'command',action:'stop',taskId:42,runId:'run'}}
  const receipt = {...entry(9, 'Requested'),principal:'agent:worker',entry:{...entry(9,'').entry,kind:'receipt',replyTo:8,taskId:42,runId:'run',receiptState:'stop-requested'}}
  const result = {...entry(10, 'Cancelled'),principal:'agent:worker',entry:{...entry(10,'').entry,kind:'result',taskId:42,runId:'run',resultState:'cancelled'}}
  expect(receiptLabel(command,[receipt,result],'worker')).toContain('confirmed cancellation')
  for(const wrong of [{...result,id:7},{...result,principal:'operator'},{...result,entry:{...result.entry,runId:'other'}},{...result,entry:{...result.entry,taskId:43}},{...result,entry:{...result.entry,resultState:undefined}}])
    expect(receiptLabel(command,[receipt,wrong],'worker')).toContain('awaiting termination')
  expect(receiptLabel(command,[result],'worker')).toContain('awaiting worker')
  console.log('Verified: cancellation text, wrong identities/runs, older results and missing receipts cannot claim confirmed termination.')
})


test('answering a worker question prepares an exact target and requires a separate send', async () => {
  const question = { ...entry(30, 'Choose a behavior'), principal: 'agent:worker', entry: { requestId: 'question', kind: 'question', body: 'Choose a behavior', taskId: 7, runId: 'c21944b4-7a53-46a7-b597-7463b526df26' } }
  const api = vi.fn(async (path: string, options?: RequestInit) => path === '/whoami' ? caller : options ? { ...entry(31, ''), entry: JSON.parse(String(options.body)) } : page([question]))
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Answer this question' }))
  expect(api.mock.calls.filter(call => call[1])).toHaveLength(0)
  expect((screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Message to worker'), { target: { value: 'Keep the existing behavior.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
  await screen.findByText('Keep the existing behavior.')
  expect(JSON.parse(String(api.mock.calls.find(call => call[1])![1]!.body))).toMatchObject({ kind: 'command', action: 'answer', replyTo: 30, taskId: 7, runId: question.entry.runId })
  expect(screen.queryByText('Answer delivered by worker')).toBeNull()
  console.log('Verified: inline question answers require an explicit send and preserve exact question/task/run targeting.')
})

test('only an exact authenticated answer receipt marks a conversation question delivered', () => {
  const question = { ...entry(30, 'Question'), principal: 'agent:worker', entry: { ...entry(30, 'Question').entry, kind: 'question', taskId: 7, runId: 'run' } }
  const command = { ...entry(31, 'Answer'), entry: { ...entry(31, 'Answer').entry, kind: 'command', action: 'answer', replyTo: 30, taskId: 7, runId: 'run' } }
  const receipt = { ...entry(32, 'Delivered'), principal: 'agent:worker', entry: { ...entry(32, 'Delivered').entry, kind: 'receipt', receiptState: 'answer-sent', replyTo: 31, taskId: 7, runId: 'run' } }
  expect(questionAnswered(question, [question, command], 'worker')).toBe(false)
  expect(questionAnswered(question, [question, command, receipt], 'worker')).toBe(true)
  for (const wrong of [ { ...receipt, principal: 'agent:other' }, { ...receipt, entry: { ...receipt.entry, runId: 'other' } }, { ...receipt, entry: { ...receipt.entry, receiptState: 'refused' } }, { ...receipt, entry: { ...receipt.entry, replyTo: 99 } } ]) {
    expect(questionAnswered(question, [question, command, wrong], 'worker')).toBe(false)
  }
  console.log('Verified: saved, refused, forged and unrelated answer receipts do not imply question delivery.')
})


test('new worker questions or runs supersede old answer actions without changing their history', async () => {
  const old = { ...entry(30, 'Earlier question'), principal: 'agent:worker', entry: { ...entry(30, 'Earlier question').entry, kind: 'question', taskId: 7, runId: 'old-run' } }
  const fresh = { ...entry(35, 'Current question'), principal: 'agent:worker', entry: { ...entry(35, 'Current question').entry, kind: 'question', taskId: 7, runId: 'new-run' } }
  expect(questionSuperseded(old, [old, fresh], 'worker')).toBe(true)
  for (const unrelated of [{ ...fresh, principal: 'operator' }, { ...fresh, id: 20 }, { ...fresh, entry: { ...fresh.entry, taskId: 8 } }, { ...fresh, entry: { ...fresh.entry, kind: 'message' } }])
    expect(questionSuperseded(old, [old, unrelated], 'worker')).toBe(false)
  expect(questionSuperseded(old, [old, { ...fresh, entry: { ...fresh.entry, kind: 'run' } }], 'worker')).toBe(true)
  const api = vi.fn(async (path: string) => path === '/whoami' ? caller : page([old, fresh]))
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  await screen.findByText('Earlier question')
  expect(screen.getAllByRole('button', { name: 'Answer this question' })).toHaveLength(1)
  expect(screen.getByText(/Historical question/)).toBeTruthy()
  console.log('Verified: worker replacements retire only the old question action, preserving history and unrelated tasks.')
})

test('oversized answer drafts remain editable and are not posted to a host that will reject them', async () => {
  const question = { ...entry(30, 'Question'), principal: 'agent:worker', entry: { ...entry(30, 'Question').entry, kind: 'question', taskId: 7, runId: 'c21944b4-7a53-46a7-b597-7463b526df26' } }
  const api = vi.fn(async (path: string, _options?: RequestInit) => path === '/whoami' ? caller : page([question]))
  render(<AgentWorkerConversation api={api as Api} agentId="worker" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Answer this question' }))
  const input = screen.getByLabelText('Message to worker') as HTMLTextAreaElement
  expect(input.maxLength).toBe(8000)
  fireEvent.change(input, { target: { value: 'x'.repeat(8001) } })
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
  await screen.findByText(/Answers must be 8,000/)
  expect(input.value.length).toBe(8001)
  expect(input.disabled).toBe(false)
  expect(api.mock.calls.filter(call => call[1])).toHaveLength(0)
  console.log('Verified: over-limit answers retain the editable draft without a write or frozen retry.')
})
