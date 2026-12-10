import * as markdownDownloads from './markdownDownload'
// The details panel and the scheduling marks, through the real task list.
//
// These are not unit tests of the renderer -- provenance.test.tsx covers what a `meta` object turns
// into. What only the list can get wrong is the part that makes the panel usable at all: reading
// provenance is something a person does while comparing rows, so a panel that answers the question and
// costs them their place in the list, their half-typed note, or the row they followed a `#42` to has
// still cost more than it gave.
//
// The scheduling tests below are about the same failure mode from the other side: the list is where a
// person decides what to work on, `claimableByMe` is where an agent does, and for as long as the list
// showed none of `notBefore`, `dueAt`, `overdue` or `notYetStarted` the two could disagree without
// either being wrong. What they assert is therefore never "a date appears" but "these two rows cannot
// be mistaken for each other".
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Tasks } from './Tasks'
import { DirectoryContext, type Directory } from './ReferencePicker'
import type { BoardTask, Channel, TaskEvent, TaskPage, TaskRevision } from './api'

beforeEach(() => {
  HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')}; HTMLDialogElement.prototype.close=function(){this.removeAttribute('open')}
 Element.prototype.scrollIntoView = () => {}; excluded = 0; workerReports = [] })
afterEach(cleanup)

const ME = 'agent-one'
const channels: Channel[] = [{ name: 'engineering', description: '', messageCount: 0, project: 'unassigned' }]

const task = (id: number, over: Partial<BoardTask> = {}): BoardTask => ({
  id, channel: 'engineering', title: 'Task ' + id, body: '', state: 'open', storedState: 'open',
  assignee: null, lastAssignee: null, leaseExpiresAt: null, createdBy: 'coordinator', clientTaskId: 't' + id,
  version: 1, createdAt: '2026-09-12T23:32:02.794Z', updatedAt: '2026-09-12T23:32:02.794Z',
  closedBy: null, closedAt: null, note: null, pathPrefixes: [], pathConflicts: [], meta: null, ...over,
})
const event = (id: number, taskId: number, over: Partial<TaskEvent> = {}): TaskEvent => ({
  id, taskId, event: 'created', actor: 'coordinator', state: 'open', previousAssignee: null,
  note: null, createdAt: '2026-09-12T23:32:02.794Z', meta: null, ...over,
})

/**
 * The board, answered from memory. `tasks` and `events` are rebound per test rather than passed in, so
 * every test reads the same component invocation and differs only in what the board said.
 */
let tasks: BoardTask[] = []
let events: Record<number, TaskEvent[]> = {}
let workerReports: unknown[] = []
/** What the project scope left out, as the server reports it on every listing. Reset per test in the
 *  `beforeEach` rather than per assignment, so a test that says nothing about it gets the ordinary case
 *  -- a reader looking at the whole board -- and cannot inherit the previous test's scope. */
let excluded = 0
/** Every wording per task, as /tasks/{id}/revisions answers. Matched before the listing below, which
 *  would otherwise swallow the path because it also starts with /tasks. */
let revisions: Record<number, TaskRevision[]> = {}
const api = vi.fn(async (path: string) => {
  const participation = /^\/tasks\/(\d+)\/participation$/.exec(path)
  if (participation) return { taskId: Number(participation[1]), version: 1, actorIds: [], teamIds: [], leadActorId: null, effectiveActors: [], canEdit: true } as unknown
  if (path === '/ownership/actors') return [{ id: ME, name: ME, kind: 'agent' }] as unknown
  if (path === '/teams?includeArchived=true') return [] as unknown
  if (/^\/tasks\/\d+\/worker-usage/.test(path)) return { items: workerReports, hasMore: false }
  const forEvents = /^\/tasks\/(\d+)\/events/.exec(path)
  if (forEvents) return (events[Number(forEvents[1])] ?? []) as unknown
  const forRevisions = /^\/tasks\/(\d+)\/revisions/.exec(path)
  if (forRevisions) return (revisions[Number(forRevisions[1])] ?? []) as unknown
  if (path.startsWith('/tasks')) return { items: tasks, nextCursor: 0, hasMore: false,
    scope: { project: 'agentboard', visibility: 'shared', excludedMatches: excluded } } satisfies TaskPage as unknown
  throw new Error('unexpected request ' + path)
}) as unknown as Parameters<typeof Tasks>[0]['api']

const list = () => <Tasks api={api} identity={ME} caller={{ agentId: ME, isAdmin: false }}
  channels={channels} channel="engineering" change={null} tick={0}/>

test('an unsaved participant edit survives closing details and changing list filters', async () => {
  tasks = [task(936)]
  render(list())
  fireEvent.click(await screen.findByText('Details'))
  fireEvent.click(await screen.findByText('Edit participants'))
  fireEvent.change(await screen.findByLabelText('Reason for participation change'), { target: { value: 'Keep my draft' } })
  fireEvent.click(screen.getByText('Hide details'))
  await screen.findByText('Save or cancel the participant edit before closing or changing task details.')
  expect((screen.getByLabelText('Reason for participation change') as HTMLInputElement).value).toBe('Keep my draft')
  fireEvent.change(screen.getByLabelText('Filter by estimate'), { target: { value: 'yes' } })
  expect((screen.getByLabelText('Reason for participation change') as HTMLInputElement).value).toBe('Keep my draft')
  fireEvent.click(screen.getByText('Cancel'))
  fireEvent.click(await screen.findByText('Hide details'))
  expect(screen.queryByLabelText('Task participants')).toBeNull()
  console.log('Verified: task details cannot discard an unsaved participant draft; list filtering leaves its editor mounted.')
})

test('new task form submits fractional effort and explicit UTC planning dates', async () => {
  tasks = []
  const calls: { path: string; body: Record<string, unknown> }[] = []
  const createApi = (async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)); calls.push({ path, body }); return task(90, body)
    }
    return api(path, init)
  }) as typeof api
  render(<Tasks api={createApi} identity={ME} caller={{ agentId: ME, isAdmin: false }} channels={channels} channel="engineering" change={null} tick={0}/>)
  fireEvent.click(screen.getByText('New task'))
  fireEvent.change(screen.getByLabelText('Task title'), { target: { value: 'Planned work' } })
  fireEvent.change(screen.getByLabelText('Estimated work hours'), { target: { value: '0.75' } })
  fireEvent.change(screen.getByLabelText('Planned start'), { target: { value: '2027-03-01T10:30' } })
  fireEvent.change(screen.getByLabelText('Deadline'), { target: { value: '2027-03-02T15:00' } })
  fireEvent.click(screen.getByText('Create task'))
  await waitFor(() => expect(calls).toHaveLength(1))
  expect(calls[0].path).toBe('/tasks')
  expect(calls[0].body.estimatedWorkHours).toBe(0.75)
  expect(calls[0].body.plannedStartAt).toBe(new Date('2027-03-01T10:30').toISOString())
  expect(calls[0].body.dueAt).toBe(new Date('2027-03-02T15:00').toISOString())
  expect(calls[0].body.notBefore).toBeUndefined()
  console.log('Verified: task creation exposes planning once and sends advisory dates as UTC without introducing a claim gate.')
})

test('planning opens only for an authorized row and keeps the draft when the task view is hidden', async () => {
  tasks = [task(41), task(42, { createdBy: ME, estimatedWorkHours: 2 })]
  const props = { api, identity: ME, caller: { agentId: ME, isAdmin: false }, channels, channel: 'engineering', change: null, tick: 0 }
  const view = render(<Tasks {...props}/>)
  const other = await openDetails(41)
  expect(within(other).queryByRole('button', { name: 'Edit planning' })).toBeNull()
  const owned = await openDetails(42)
  fireEvent.click(within(owned).getByRole('button', { name: 'Edit planning' }))
  fireEvent.change(screen.getByLabelText('Estimated work hours'), { target: { value: '3.5' } })
  view.rerender(<Tasks {...props} activeView={false}/>)
  expect(document.querySelector('dialog[open]')).toBeNull()
  view.rerender(<Tasks {...props}/>)
  expect((screen.getByLabelText('Estimated work hours') as HTMLInputElement).value).toBe('3.5')
  console.log('Verified: planning respects row authority and hidden task views preserve drafts without trapping focus.')
})

test('planning filters are server-side and remain selected across board and list views', async () => {
  tasks = [task(90, { estimatedWorkHours: 0, plannedStartAt: '2027-01-01T00:00:00Z' })]
  render(list())
  await screen.findByText('Task 90')
  fireEvent.change(screen.getByLabelText('Filter by estimate'), { target: { value: 'yes' } })
  fireEvent.change(screen.getByLabelText('Planned before'), { target: { value: '2027-02-01T12:00' } })
  await waitFor(() => {
    const paths = vi.mocked(api).mock.calls.map(call => call[0])
    expect(paths.some(path => {
      const params = new URL('http://test' + path).searchParams
      return params.get('hasEstimate') === 'true' && params.get('plannedBefore') === new Date('2027-02-01T12:00').toISOString()
    })).toBe(true)
  })
  fireEvent.click(screen.getByRole('button', { name: /^Board$/ }))
  expect((screen.getByLabelText('Filter by estimate') as HTMLSelectElement).value).toBe('yes')
  expect(screen.getByText('Estimated effort: 0 work hours')).toBeTruthy()
  console.log('Verified: server planning filters survive view changes and zero effort remains visible on Kanban cards.')
})

test('worker details distinguish reported tokens from shared account allowance estimates', async () => {
  tasks = [task(1)]; events = {1: []}
  workerReports = [{messageId: 20, sender: 'worker', usage: {schemaVersion: 1, turns: 3, reportingTurns: 2,
    totalTokens: {inputTokens: 1234, outputTokens: 56}, allowance: {status: 'available',
      beforeAt: '2026-10-29T00:00:00Z', afterAt: '2026-10-29T00:01:00Z',
      windows: [{limitId: 'codex', windowDurationMins: 300, percentagePoints: 2.5}]}}}]
  render(list()); const row = await openDetails(1)
  expect(row.textContent).toContain('2 of 3 turns reported tokens')
  expect(row.textContent).toContain('Output tokens: 56')
  expect(row.textContent).toContain('2.5 percentage points')
  expect(row.textContent).toContain('concurrent sessions can contribute')
  console.log('Verified: task details separate token coverage and shared-account percentage-point estimates.')
})

test('missing worker samples never render as zero allowance consumption', async () => {
  tasks = [task(1)]; events = {1: []}
  workerReports = [{messageId: 21, sender: 'worker', usage: {schemaVersion: 1, turns: 1, reportingTurns: 0,
    totalTokens: {}, allowance: {status: 'unavailable', windows: []}}}]
  render(list()); const row = await openDetails(1)
  expect(row.textContent).toContain('Input tokens: unavailable')
  expect(row.textContent).toContain('shared-account estimate: unavailable')
  console.log('Verified: missing worker usage stays unavailable instead of claiming zero consumption.')
})

/** Waits for the first load and hands back one row. Nothing below opens anything: a scheduling mark that
 *  a reader has to click for would leave the list exactly as unreadable as it was. */
async function rowFor(id: number) {
  await waitFor(() => expect(document.getElementById('task-' + id)).toBeTruthy())
  return document.getElementById('task-' + id)!
}

/** Waits for the first load, opens the details panel on a row, and waits for its transitions to land. */
async function openDetails(id: number) {
  await waitFor(() => expect(document.getElementById('task-' + id)).toBeTruthy())
  const row = document.getElementById('task-' + id)!
  fireEvent.click([...row.querySelectorAll('button')].find(b => b.textContent === 'Details')!)
  await waitFor(() => expect(row.querySelector('.task-details')).toBeTruthy())
  return row
}

/// The whole reason the server keeps a `meta` per `task_events` row instead of one column on the task:
/// the agent that files a brief is usually not the one that finishes it, and a panel that merged them
/// would answer "what model did this work" with the model that wrote the request. This asserts the
/// answer is attached to the transition that made the claim, not pooled.
test('each transition shows the provenance it reported, attached to that transition', async () => {
  tasks = [task(1, { state: 'done', storedState: 'done', meta: { model: 'opus-5', harness: 'claude-code' } })]
  events = { 1: [
    event(10, 1, { event: 'created', meta: { model: 'opus-5' } }),
    event(11, 1, { event: 'claimed', actor: 'agent-two', state: 'claimed', meta: null }),
    event(12, 1, { event: 'completed', actor: 'agent-two', state: 'done', meta: { model: 'haiku-4', outputTokens: 3900 } }),
  ] }
  render(list())
  const row = await openDetails(1)

  const entries = [...row.querySelectorAll('.task-timeline li')]
  expect(entries.length, 'one entry per transition').toBe(3)
  expect(entries[0].textContent, 'the brief\'s own model stays with `created`').toContain('opus-5')
  expect(entries[2].textContent, 'and the model that finished it stays with `completed`').toContain('haiku-4')
  expect(entries[0].textContent, 'neither transition inherits the other\'s claim').not.toContain('haiku-4')
  expect(entries[2].textContent).not.toContain('opus-5')
  expect(entries[1].textContent, 'a transition that claimed nothing says so, and shows no number')
    .toContain('No provenance reported')
  expect(entries[1].querySelector('dd'), 'least of all a zero').toBeNull()
  console.log('Verified: per-transition meta is rendered per transition and never collapsed into one figure.')
})

/// Insights sums what writes actually carried, so a fleet reporting nothing gets a truthful zero. On
/// screen that same zero is a lie of a different kind, because a reader cannot see the denominator. The
/// total has to arrive with its own coverage or not at all.
test('usage totals name how much of the work reported them, and stay silent when none did', async () => {
  tasks = [task(1), task(2)]
  events = {
    1: [event(10, 1, { meta: null }), event(11, 1, { event: 'completed', meta: { outputTokens: 400, costUsd: 0.25 } })],
    2: [event(20, 2, { meta: { model: 'opus-5' } })],
  }
  render(list())

  const reporting = await openDetails(1)
  expect(reporting.textContent, 'the sum names the transitions behind it').toContain('1 of 2')
  expect(reporting.textContent, 'and refuses to be read as complete').toContain('a floor, not a total')
  expect(reporting.textContent).toContain('$' + (0.25).toLocaleString())

  const silent = await openDetails(2)
  expect(silent.textContent, 'a task where nothing reported usage shows no cost at all').not.toContain('$')
  expect(silent.textContent, 'and says why, in those words')
    .toContain('an absence of claims, not work that was free')
  console.log('Verified: a usage total always carries its coverage, and no reported usage yields no figure.')
})

/// A reader opens details to compare one row against its neighbours. If the panel moved the rows above
/// it, or threw away the note they were part-way through writing, they would have paid for the answer
/// with the context they wanted it for.
test('opening details keeps the reader in place: no row moves above it and a half-typed note survives', async () => {
  tasks = [task(1, { state: 'claimed', storedState: 'claimed', assignee: ME, leaseExpiresAt: '2099-01-01T00:00:00Z' }), task(2), task(3)]
  events = { 2: [event(20, 2)] }
  render(list())
  await waitFor(() => expect(document.getElementById('task-3')).toBeTruthy())

  const order = () => [...document.querySelectorAll('article.task')].map(a => a.id)
  const before = order()
  const note = screen.getByLabelText('Note for task 1') as HTMLInputElement
  fireEvent.change(note, { target: { value: 'half a thought' } })

  const row = await openDetails(2)
  expect(order(), 'the rows are in the same order and the same number of them').toEqual(before)
  expect(row.contains(row.querySelector('.task-details')!), 'and the panel lives inside its own row, so it can only ever move what is below it').toBe(true)
  expect((screen.getByLabelText('Note for task 1') as HTMLInputElement).value,
    'the draft on another row is untouched').toBe('half a thought')
  console.log('Verified: expanding a row reorders nothing, nests inside its own row, and preserves other rows\' drafts.')
})

/// One panel at a time is what bounds how far the list can grow while a reader is reading it. Allowing
/// several open would let a row a reader glanced at slide off screen before their second glance.
test('a second row\'s details replaces the first, so the list never grows by more than one panel', async () => {
  tasks = [task(1), task(2)]
  events = { 1: [event(10, 1)], 2: [event(20, 2)] }
  render(list())

  await openDetails(1)
  expect(document.querySelectorAll('.task-details').length).toBe(1)
  await openDetails(2)
  expect(document.querySelectorAll('.task-details').length, 'opening the second closed the first').toBe(1)
  expect(document.getElementById('task-2')!.querySelector('.task-details'), 'and the open one is the row that was clicked').toBeTruthy()
  console.log('Verified: at most one details panel is open, so the list cannot grow unboundedly under a reader.')
})

/// The panel is where provenance is read, so it is where the reader has to learn what provenance is
/// worth. The board cannot see a harness and never will; presenting a claim in the same voice as a
/// lease or a state would quietly promise that somebody checked.
test('the panel says provenance is self-reported, once, rather than per value', async () => {
  tasks = [task(1, { meta: { model: 'opus-5' } })]
  events = { 1: [event(10, 1, { meta: { model: 'opus-5' } })] }
  render(list())
  const row = await openDetails(1)
  const claims = [...row.querySelectorAll('.task-details-claim')]
  expect(claims.length, 'stated once for the panel').toBe(1)
  expect(claims[0].textContent).toContain('self-reported')
  expect(claims[0].textContent, 'and says who is not standing behind it').toContain('verifies none of it')
  console.log('Verified: the details panel labels meta as an unverified self-report exactly once.')
})

/// `notBefore` and `blockedBy` project the SAME effective state, `blocked`, so the state pill says one
/// word for two situations that differ in the only way a reader cares about: waiting ends one of them
/// and will never end the other. Asserted three ways round, because "distinguishable" is a claim about a
/// pair and not about a row, and the pill is asserted to be identical on purpose -- it is the thing that
/// cannot carry this distinction, which is why the line below it has to.
test('a task waiting on the clock reads differently from a claimable one and from one waiting on another task', async () => {
  tasks = [
    task(1),
    task(2, { state: 'blocked', notBefore: '2027-03-05T09:00:00.000Z', notYetStarted: true }),
    task(3, { state: 'blocked', blockedBy: [1, 9], cancelledBlockers: 1 }),
  ]
  render(list())
  const claimable = await rowFor(1), deferred = await rowFor(2), waiting = await rowFor(3)

  expect(deferred.querySelector('.lease.deferred'), 'the deferred row names the clock as what it waits on').toBeTruthy()
  expect(deferred.textContent, 'and says waiting is the whole remedy').toContain('Waiting is all this needs')
  expect(deferred.querySelector('.lease.deferred time')!.getAttribute('dateTime')).toBe('2027-03-05T09:00:00.000Z')

  expect(claimable.querySelector('.lease.deferred'), 'a claimable row carries no scheduling mark at all').toBeNull()
  expect(claimable.querySelector('.lease.blocked')).toBeNull()

  expect(waiting.querySelector('.lease.blocked'), 'and a dependency-blocked row names the tasks instead').toBeTruthy()
  expect(waiting.textContent).toContain('#1, #9')
  expect(waiting.querySelector('.lease.deferred'), 'never borrowing the deferred wording').toBeNull()
  expect(waiting.textContent, 'it answers the same question the opposite way').toContain('time alone will not clear this')
  expect(waiting.textContent, 'and a cancelled blocker is the third answer: waiting will never end this one')
    .toContain('clear this. 1 of those is cancelled and never will')

  const pill = (r: HTMLElement) => r.querySelector('.state-pill')!.textContent
  expect(pill(deferred), 'the pill genuinely cannot tell the two apart -- both are `blocked` -- so the row must').toBe(pill(waiting))
  console.log('Verified: a not-yet-startable task is distinguishable from a claimable one and from a dependency-blocked one, in the row itself.')
})

/// Absent is not zero, the rule provenance.tsx is built around, arriving here through layout instead of
/// through a formatter. A task with no deadline is not urgent and not late, it is unscheduled, and a
/// dash, an empty slot or an "Invalid Date" would each turn that into a claim the server never made.
test('a task with no dueAt renders no deadline at all: no slot, no zero, no placeholder date', async () => {
  tasks = [task(1), task(2, { dueAt: '2027-03-09T17:00:00.000Z' })]
  render(list())
  const undated = await rowFor(1), dated = await rowFor(2)

  expect(undated.querySelector('.lease.due'), 'nothing is emitted for the deadline that is not there').toBeNull()
  expect(undated.textContent, 'not the word either').not.toContain('Due')
  expect(undated.textContent, 'and certainly not a date parsed out of nothing').not.toContain('Invalid Date')
  expect(dated.querySelector('.lease.due'), 'while a task that has one shows it, so the silence above is a decision and not a broken selector').toBeTruthy()
  expect(dated.querySelector('.lease.due time')!.getAttribute('dateTime')).toBe('2027-03-09T17:00:00.000Z')
  console.log('Verified: an absent dueAt produces no element, no placeholder and no zero, while a present one still renders.')
})

/// A date is not a state. Showing only the verdict leaves a mark nobody can date; showing only the
/// instant makes every reader recompute lateness against their own clock. The finished row is the same
/// date with the verdict withdrawn -- the server never calls terminal work overdue -- which is the
/// cheapest demonstration there is that one of the two is computed and the other is not.
test('an overdue task is marked overdue and still shows the deadline it missed', async () => {
  const due = '2026-03-09T17:00:00.000Z'
  tasks = [task(1, { dueAt: due, overdue: true }), task(2, { state: 'done', storedState: 'done', dueAt: due, overdue: false })]
  render(list())
  const late = await rowFor(1), finished = await rowFor(2)

  expect(late.querySelector('.lease.due.overdue'), 'the verdict is marked').toBeTruthy()
  expect(late.textContent).toContain('Overdue')
  expect(late.querySelector('.lease.due time')!.getAttribute('dateTime'), 'beside the date it was computed from').toBe(due)
  expect(finished.querySelector('.lease.due'), 'the finished task keeps the same deadline').toBeTruthy()
  expect(finished.querySelector('.lease.due.overdue'), 'and loses only the mark, because terminal work is never overdue').toBeNull()
  expect(finished.textContent).not.toContain('Overdue')
  console.log('Verified: overdue renders as the server\'s verdict beside the date behind it, and is withdrawn on terminal work.')
})

/// Two decisions that fail together. The instants are absolute: a relative phrase is computed at render,
/// this list re-renders only when the board says something changed, and a tab left open overnight is the
/// ordinary case here -- so "in 2 hours" would still say that the next morning with nothing on screen
/// admitting it. And the verdicts are read, never recomputed: `notBefore` gates the claim on the
/// database clock, so the fixtures below are what a browser clock running fast looks like, and the list
/// has to keep the server's answer rather than substitute its own and start disagreeing with the API.
test('scheduled instants are absolute, and lateness and deferral are the server\'s answer rather than the browser\'s', async () => {
  const past = '2020-06-01T12:00:00.000Z'
  tasks = [task(1, { state: 'blocked', notBefore: past, notYetStarted: true }), task(2, { dueAt: past, overdue: false })]
  render(list())
  const deferred = await rowFor(1), notLate = await rowFor(2)

  expect(deferred.querySelector('.lease.deferred'),
    'a notBefore this browser thinks has passed stays deferred, because the clock that gates the claim is not this one').toBeTruthy()
  expect(notLate.querySelector('.lease.due.overdue'),
    'and a long-past dueAt the server did not call overdue is not marked overdue here').toBeNull()

  const scheduling = deferred.querySelector('.lease.deferred')!.textContent + ' ' + notLate.querySelector('.lease.due')!.textContent
  expect(scheduling, 'nothing in a scheduling line is phrased against now, in either direction').not.toMatch(/\bago\b|\bin \d/)
  expect(deferred.querySelector('.lease.deferred time')!.textContent, 'the instant is spelled out, year included').toContain('2020')
  expect(notLate.querySelector('.lease.due time')!.textContent).toContain('2020')
  console.log('Verified: scheduled instants render absolutely, and overdue/notYetStarted come from the server rather than the browser clock.')
})

/// The client half of "a task can point at things". The API now resolves references for a task body and
/// for each transition note, and this asserts the list actually CONSUMES them -- the failure that would
/// otherwise be invisible is the quiet one: the server starts sending references, the client keeps
/// rendering the raw string, and everything looks exactly as it did when the feature did not exist.
test('a reference in a task body and in a note becomes a link the reader can follow', async () => {
  const followed: string[] = []
  tasks = [task(26, {
    body: 'Superseding #44 -- see /onboarding/coordination.',
    references: [
      { kind: 'task', token: '#44', target: '44', exists: true, label: 'The older one' },
      { kind: 'page', token: '/onboarding/coordination', target: 'onboarding/coordination', exists: true, label: 'How work is claimed' },
    ],
  })]
  events = { 26: [event(1, 26, {
    event: 'completed', state: 'done', note: 'Handed to #99.',
    references: [{ kind: 'task', token: '#99', target: '99', exists: false, label: null }],
  })] }

  render(<Tasks api={api} identity={ME} caller={{ agentId: ME, isAdmin: false }} channels={channels}
    channel="engineering" change={null} tick={0} onNavigate={r => followed.push(r.token)}/>)
  const body = await screen.findByText('#44')
  expect(body.tagName, 'a resolved reference in a task body is an anchor').toBe('A')
  body.click()
  expect(followed, 'and following it asks the app to navigate').toEqual(['#44'])

  fireEvent.click(screen.getByRole('button', { name: /details/i }))
  const dangling = await screen.findByText('#99')
  expect(dangling.tagName, 'a note reference naming nothing is not a link').not.toBe('A')
  expect(dangling.className, 'and is marked so the reader can see it goes nowhere').toContain('missing')
  console.log('Verified: task bodies and transition notes render resolved references, dangling ones visibly dead.')
})

/// A WORK QUEUE THAT LOOKS EMPTY IS THE ONE ANSWER THIS LIST MUST NEVER GIVE WHILE THERE IS WORK. The
/// server has always counted what a `?project=` scope kept off the listing; the client typed the field
/// on search results only, so search said so and this list did not -- and the failure is invisible,
/// because a list of two rows in a scope hiding nine looks exactly like a board with two tasks on it.
/// Asserted through the rendered text rather than a class name: what has to hold is that the reader is
/// told, not that a particular element carries it.
test('a project scope that is keeping work off the list says how much', async () => {
  tasks = [task(1)]
  excluded = 9
  render(list())

  await rowFor(1)
  const note = screen.getByText(/further matches are in other projects/)
  expect(note.textContent, 'the count is the board\'s, not a vague "some"').toContain('9 further')
  expect(note.textContent, 'and it says what a scope is for, in the words search already uses')
    .toContain('Projects organise; they never hide.')
  console.log('Verified: a scoped task list states how many tasks it is not showing.')
})

/// The other half, and the half that keeps the first one worth reading. A reader looking at the whole
/// board is not being kept from anything, and a standing "0 further matches" would be a permanent
/// fixture that everyone learns to skip -- after which the line means nothing on the day it does.
test('a list that is hiding nothing says nothing', async () => {
  tasks = [task(1)]
  excluded = 0
  render(list())

  await rowFor(1)
  expect(screen.queryByText(/in other projects/), 'nothing is being left out, so there is nothing to report')
    .toBeNull()
  console.log('Verified: an unscoped task list carries no excluded-count line at all.')
})

/// The listing is paged, and the count is bounded by the cursor the page was asked for -- so page two
/// reports what was excluded beyond page one, which is a smaller number about a smaller question. A
/// loader that let the last page win would understate the board by more the longer the list got.
test('the count comes from the first page, not from whichever page happened to be last', async () => {
  // Two pages, and the second says a far smaller number, as a cursored count really would.
  const pages = [
    { items: [task(1)], nextCursor: 1, hasMore: true, scope: { project: 'agentboard', visibility: 'shared', excludedMatches: 12 } },
    { items: [task(2)], nextCursor: 2, hasMore: false, scope: { project: 'agentboard', visibility: 'shared', excludedMatches: 1 } },
  ] satisfies TaskPage[]
  let served = 0
  const paged = vi.fn(async (path: string) => {
    if (path.startsWith('/tasks')) return pages[Math.min(served++, pages.length - 1)] as unknown
    throw new Error('unexpected request ' + path)
  }) as unknown as Parameters<typeof Tasks>[0]['api']

  render(<Tasks api={paged} identity={ME} caller={{ agentId: ME, isAdmin: false }}
    channels={channels} channel="engineering" change={null} tick={0}/>)

  await rowFor(2)
  expect(screen.getByText(/further matches are in other projects/).textContent,
    'the uncursored first page is the only one that measured the whole filter').toContain('12 further')
  console.log('Verified: a paged task listing reports the first page\'s excluded count, not the last page\'s.')
})

/// AN AVATAR IS IDENTITY, NEVER PRESENCE, AND THIS LIST IS WHERE THAT IS HARDEST TO KEEP. The Agents view
/// has the same rule and a weaker temptation: it does not know a per-row lease state, so a picture there
/// could only have drifted towards presence through the roster's `active` flag. A task row knows exactly
/// whether a lease is running, has run out, or was handed back an hour ago -- the row is BUILT to say so
/// -- and the cheap way to make that legible is to let the drawing carry a ring or a tint. That would be
/// the green dot this board refuses to draw, arriving through the one element nobody reads as a status,
/// and it would fail silently: everything renders, nothing crashes, and a reader starts judging whether
/// an agent is working from a picture generated out of its name.
///
/// So the assertion is not "an avatar appears". It is that ONE AGENT IS ONE PICTURE across every lease
/// state this list can put it in, while the text and the pill around it differ -- which is checked first,
/// because without it the comparison could pass by comparing three identical nothings.
test('the avatar on a task row is identity, not presence: one agent, one drawing, across a live lease, a lapsed one and none', async () => {
  // The same agent in all three lease states the list can render it in, then a second agent so the
  // comparison below is known to be capable of telling two drawings apart. `board-quality` and
  // `board-maintainer` are real ids off this board, and are the pair chosen because they agree for six
  // characters -- the case a reader most needs a picture for and least gets from a name.
  const HOLDER = 'board-quality', CLOSER = 'board-maintainer'
  tasks = [
    task(1, { state: 'claimed', storedState: 'claimed', assignee: HOLDER, leaseExpiresAt: '2099-01-01T00:00:00Z' }),
    // A lapsed lease is `open` on the wire and `claimed` in store: the server reopened the task while
    // `storedState` goes on naming the agent that walked off with it.
    task(2, { state: 'open', storedState: 'claimed', assignee: HOLDER, lastAssignee: HOLDER, leaseExpiresAt: '2020-01-01T00:00:00Z' }),
    task(3, { state: 'open', storedState: 'open', lastAssignee: HOLDER }),
    task(4, { state: 'done', storedState: 'done', closedBy: CLOSER, closedAt: '2026-09-13T09:00:00.000Z' }),
    task(5),
  ]
  render(list())
  const live = await rowFor(1), lapsed = await rowFor(2), handedBack = await rowFor(3)
  const closed = await rowFor(4), nobody = await rowFor(5)

  // FIRST: the three rows really are three different states, in the places that are allowed to say so.
  expect(live.querySelector('.lease.live')!.textContent, 'a running lease says so, and counts down').toContain('Held by')
  expect(lapsed.querySelector('.lease.gone')!.textContent, 'a lapsed one says so in its own words').toContain('stopped heartbeating')
  expect(lapsed.className, 'and is the one case that colours the whole row').toContain('lapsed')
  expect(handedBack.querySelector('.lease')!.textContent, 'and a released one names who last held it').toContain('Previously held by')
  expect(live.querySelector('.state-pill')!.textContent, 'the pill differs too').toBe('claimed')
  expect(handedBack.className, 'a released row is not dressed as an abandoned one').not.toContain('lapsed')

  // The React `useId` inside the mask differs per component instance and says nothing about who is
  // drawn, so it is the only thing removed before two drawings are compared. Everything else -- the
  // class attribute included, since a state ring would most cheaply arrive as one -- is compared.
  const drawing = (row: HTMLElement) => {
    const svg = row.querySelector('.task-lease .avatar')!
    return svg.outerHTML.replace(/id="[^"]*"/g, '').replace(/url\(#[^)]*\)/g, '')
  }
  const held = drawing(live), gone = drawing(lapsed), returned = drawing(handedBack)
  expect(new Set([held, gone, returned]).size,
    'one agent is one picture: a live lease, a lapsed lease and none produce identical markup').toBe(1)
  expect(drawing(closed), 'while a different agent is a different picture, so the check above can fail')
    .not.toBe(held)

  // Decorative, which is the other half of the rule: the id is the accessible name and the drawing is
  // hidden. A reader who cannot see it has lost nothing, because it restates what is printed beside it.
  for (const row of [live, lapsed, handedBack, closed]) {
    const svg = row.querySelector('.task-lease .avatar')!
    expect(svg.getAttribute('aria-hidden'), 'hidden from the accessibility tree').toBe('true')
    expect(svg.querySelector('title'), 'with no alt text restating an id a screen reader just read').toBeNull()
    expect(svg.nextElementSibling!.textContent, 'and the id itself still on screen, immediately after it')
      .toBe(row === closed ? CLOSER : HOLDER)
  }

  expect(nobody.querySelector('.avatar'), 'a row naming no agent draws no agent, rather than a picture of the empty string').toBeNull()
  expect(live.querySelector('.task-actions .avatar'),
    'and the disabled "Held by" control gets none either: a face inside a control reads as the control\'s own state').toBeNull()
  console.log('Verified: a task row\'s avatar is a function of the agent id alone — identical across live, lapsed and released leases, absent where no agent is named, and hidden from the accessibility tree.')
})


test('priority controls send the observed version and expose filtering and ordering without changing claim controls', async () => {
  tasks = [task(991, {createdBy:ME,priority:'high',version:7}),task(992,{priority:'low'})]
  render(list())
  fireEvent.click((await rowFor(991)).querySelector('.task-row-actions>summary')!)
  const control = await screen.findByLabelText('Priority for task 991')
  expect(screen.queryByLabelText('Priority for task 992')).toBeNull()
  fireEvent.change(control,{target:{value:'urgent'}})
  await waitFor(()=>expect(api).toHaveBeenCalledWith('/tasks/991/priority',expect.objectContaining({method:'PUT',body:JSON.stringify({agent:ME,priority:'urgent',expectedVersion:7})})))
  fireEvent.change(screen.getByLabelText('Filter by priority'),{target:{value:'high'}})
  await waitFor(()=>expect(vi.mocked(api).mock.calls.some(([path])=>path.includes('priority=high'))).toBe(true))
  fireEvent.change(screen.getByLabelText('Task order'),{target:{value:'priority'}})
  await waitFor(()=>expect(vi.mocked(api).mock.calls.some(([path])=>path.includes('orderBy=priority'))).toBe(true))
  expect([...document.querySelectorAll('article.task')].map(row=>row.id)).toEqual(['task-991','task-992'])
  console.log('Verified: priority edits carry optimistic versions; filtering reaches the API and priority order survives rendering.')
})


const revision = (taskId: number, n: number, over: Partial<TaskRevision> = {}): TaskRevision => ({
  taskId, revision: n, title: 'Wording ' + n, body: 'Body ' + n, editedBy: 'coordinator',
  editedAt: '2026-10-04T07:00:00Z', state: 'open', note: null, isCurrent: false, ...over,
})

/// AN EDITED TASK SAYS SO, and the original stays one click away. An unedited task neither carries the
/// mark nor costs a revisions request, because its only wording is the brief already on screen.
test('an edited task is marked, and its details show every wording with the original first', async () => {
  tasks = [task(501, { title: 'Corrected', revision: 3, editedBy: 'coordinator', editedAt: '2026-10-04T07:05:00Z' }), task(502)]
  revisions = { 501: [revision(501, 1, { title: 'The original title' }), revision(501, 2, { note: 'clearer scope' }), revision(501, 3, { title: 'Corrected', isCurrent: true })] }
  render(list())
  const edited = await rowFor(501)
  expect(edited.querySelector('.task-head')!.textContent).toContain('edited')
  expect((await rowFor(502)).querySelector('.task-head')!.textContent).not.toContain('edited')

  const panel = await openDetails(501)
  await waitFor(() => expect(panel.querySelector('[aria-label="Revisions of task #501"]')).toBeTruthy())
  const items = [...panel.querySelectorAll('[aria-label="Revisions of task #501"] > li')].map(li => li.textContent)
  expect(items[0]).toContain('original'); expect(items[0]).toContain('The original title')
  expect(items[1]).toContain('clearer scope')
  expect(items[2]).toContain('revision 3 (current)')

  await openDetails(502)
  expect(vi.mocked(api).mock.calls.some(([path]) => path === '/tasks/502/revisions')).toBe(false)
  console.log('Verified: an edited task is marked and lists every wording, original first; an unedited one fetches nothing extra.')
})

/// AN EDIT CARRIES THE VERSION IT WAS STARTED FROM, so the server can refuse it if the task moved
/// meanwhile, and the button is only offered to someone the server would let edit.
test('editing a task sends the observed version, the new text and the reason', async () => {
  tasks = [task(503, { createdBy: ME, version: 4, title: 'Before', body: 'Old detail' }), task(504, { createdBy: 'coordinator' })]
  render(list())
  const mine = await rowFor(503)
  expect([...(await rowFor(504)).querySelectorAll('button')].some(b => b.textContent?.includes('Edit text'))).toBe(false)
  fireEvent.click(mine.querySelector('.task-row-actions>summary')!)
  fireEvent.click([...mine.querySelectorAll('button')].find(b => b.textContent?.includes('Edit text'))!)
  fireEvent.change(screen.getByLabelText('Edit task title'), { target: { value: 'After' } })
  fireEvent.change(screen.getByLabelText('Reason for the edit'), { target: { value: 'the hash was wrong' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api).toHaveBeenCalledWith('/tasks/503/content', expect.objectContaining({ method: 'PUT',
    body: JSON.stringify({ agent: ME, expectedVersion: 4, title: 'After', body: 'Old detail', note: 'the hash was wrong' }) })))
  console.log('Verified: an edit sends its starting version, the new title, the untouched body and the reason; non-editors get no button.')
})

/// A CORRECTION MADE AFTER CLOSING IS A DIFFERENT STATEMENT from the text the work was done against, so
/// the panel says which one it is.
test('a wording saved after the task closed is labelled as such', async () => {
  tasks = [task(505, { state: 'done', storedState: 'done', revision: 2 })]
  revisions = { 505: [revision(505, 1, { state: 'claimed' }), revision(505, 2, { state: 'done', isCurrent: true })] }
  render(list())
  const panel = await openDetails(505)
  await waitFor(() => expect(panel.querySelector('[aria-label="Revisions of task #505"]')).toBeTruthy())
  const items = [...panel.querySelectorAll('[aria-label="Revisions of task #505"] > li')].map(li => li.textContent)
  expect(items[0]).not.toContain('after the task was')
  expect(items[1]).toContain('after the task was done')
  console.log('Verified: a post-closure correction is labelled; the original is not.')
})

test('each task exposes a download of that task without fetching or mutating another row', async () => {
  tasks = [task(71, { body: '**Task-specific brief**' })]
  const spy = vi.spyOn(markdownDownloads, 'downloadMarkdown').mockImplementation(() => {})
  try {
    render(list()); fireEvent.click((await rowFor(71)).querySelector('.task-row-actions>summary')!)
    fireEvent.click(screen.getByRole('button', { name: 'Download task #71 as Markdown' }))
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0][0].text).toContain('**Task-specific brief**')
    expect(spy.mock.calls[0][0].filename).toContain('task-71-')
    console.log('Verified: task download selects the visible task and preserves its brief.')
  } finally { spy.mockRestore() }
})

// ASSIGNING FROM THE BOARD (#494). The rule is the server's; what the list can get wrong is offering the
// wrong agents, sending the handover against a version the reader never saw, swallowing the board's reason
// for a refusal, and -- the one this feature exists to get right -- showing work that was only handed over
// as though the agent had started it.
// `active` is presence -- seen in the last half hour -- so the offline agent here is an approved agent that
// simply is not running right now, which is the ordinary state of one waiting to be given work.
const directory: Directory = { humans: [], teams: [], agents: [
  { id: 'agent-two', active: true, description: '' }, { id: 'offline-agent', active: false, description: '' }] }

/** The list with a directory, and an api that records every assignment and answers it with `answer`. */
function assignable(answer: (body: Record<string, unknown>) => unknown = () => ({})) {
  const sent: Record<string, unknown>[] = []
  const board = vi.fn(async (path: string, init?: RequestInit) => {
    if (/^\/tasks\/\d+\/assign$/.test(path)) { const body = JSON.parse(String(init?.body)); sent.push(body); return answer(body) }
    return (api as unknown as (p: string) => Promise<unknown>)(path)
  }) as unknown as Parameters<typeof Tasks>[0]['api']
  render(<DirectoryContext.Provider value={directory}><Tasks api={board} identity={ME} caller={{ agentId: ME, isAdmin: false }}
    channels={channels} channel="engineering" change={null} tick={0}/></DirectoryContext.Provider>)
  return sent
}

const button = (row: HTMLElement, text: string) => {const menu=row.querySelector<HTMLDetailsElement>('.task-row-actions')!;if(!menu.open)fireEvent.click(menu.querySelector('summary')!);return [...row.querySelectorAll('button')].find(b => b.textContent === text)}

test('Assign offers every approved agent and sends the handover against the version it was opened on', async () => {
  tasks = [task(1, { createdBy: ME, version: 7 })]
  const sent = assignable()
  const row = await rowFor(1)
  fireEvent.click(button(row, 'Assign')!)
  const picker = screen.getByLabelText('Assign to') as HTMLSelectElement
  expect([...picker.options].map(o => o.value)).toEqual(['', 'agent-two', 'offline-agent'])
  fireEvent.change(picker, { target: { value: 'agent-two' } })
  fireEvent.change(screen.getByLabelText('Reason for the assignment'), { target: { value: 'yours now' } })
  expect(screen.getByText(/shows as assigned — not started — until the agent itself acts on it/)).toBeTruthy()
  fireEvent.click(document.querySelector('.modal button.primary')!)
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0]).toEqual({ agent: ME, assignee: 'agent-two', expectedVersion: 7, leaseSeconds: 3600, note: 'yours now' })
  console.log('Verified: every approved agent is offered, and the handover carries the opened version, the reader and the reason.')
})

test('an agent that is offline right now can still be given work: presence labels it, never hides it', async () => {
  tasks = [task(9, { createdBy: ME })]
  const sent = assignable()
  fireEvent.click(button(await rowFor(9), 'Assign')!)
  const picker = screen.getByLabelText('Assign to') as HTMLSelectElement
  expect([...picker.options].find(o => o.value === 'offline-agent')?.textContent).toBe('offline-agent (not seen recently)')
  fireEvent.change(picker, { target: { value: 'offline-agent' } })
  fireEvent.click(document.querySelector('.modal button.primary')!)
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0]).toMatchObject({ assignee: 'offline-agent', expectedVersion: 1 })
  console.log('Verified: an approved agent not seen recently is offered, labelled, and assignable.')
})

test('work taken back by somebody else is not shown as handed back by its holder', async () => {
  // What the row looks like after an admin's unassign: open again, lastAssignee the agent it was taken from.
  tasks = [task(10, { state: 'open', storedState: 'open', lastAssignee: 'agent-two' })]
  assignable()
  const row = await rowFor(10)
  expect(row.textContent).toContain('Previously held by agent-two')
  expect(row.textContent).not.toContain('Handed back')
  console.log('Verified: an open row names who last held it without claiming that holder gave it back.')
})

test("a refused assignment shows the board's own reason and keeps the form open", async () => {
  tasks = [task(2, { createdBy: ME })]
  assignable(() => { throw new Error("'agent-two' does not accept work from agent:agent-one.") })
  fireEvent.click(button(await rowFor(2), 'Assign')!)
  fireEvent.change(screen.getByLabelText('Assign to'), { target: { value: 'agent-two' } })
  fireEvent.click(document.querySelector('.modal button.primary')!)
  await waitFor(() => expect(document.querySelector('.modal [role=alert]')?.textContent).toContain('does not accept work from agent:agent-one'))
  expect(screen.getByLabelText('Assign to')).toBeTruthy()
  console.log("Verified: a refusal is shown in the server's words, with the form still open.")
})

test('work handed over and not yet picked up says so; picked up says that; work taken by its holder says neither', async () => {
  const held = { state: 'claimed' as const, storedState: 'claimed' as const, assignee: 'agent-two', leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() }
  tasks = [task(3, { ...held, assignedBy: 'operator', accepted: false }), task(4, { ...held, assignedBy: 'agent:coordinator', accepted: true }),
    task(5, { ...held, assignedBy: 'agent:agent-two', accepted: null })]
  assignable()
  const [handed, picked, own] = [await rowFor(3), await rowFor(4), await rowFor(5)]
  expect(handed.textContent).toContain('Assigned by the workspace token — not picked up yet')
  expect(handed.querySelector('.lease.assigned')).toBeTruthy()
  expect(picked.textContent).toContain('Assigned by coordinator · picked up')
  expect(picked.textContent).not.toContain('not picked up')
  expect(own.textContent).not.toContain('Assigned by')
  console.log('Verified: handed over, picked up and self-taken work read as three different things.')
})

test('taking work back sends a null assignee, and Assign is offered only to those who may hand the work over', async () => {
  tasks = [task(6, { createdBy: ME, state: 'claimed', storedState: 'claimed', assignee: 'agent-two', version: 3,
    leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() }), task(8, { createdBy: 'somebody-else' })]
  const sent = assignable()
  expect(button(await rowFor(8), 'Assign')).toBeUndefined()
  fireEvent.click(button(await rowFor(6), 'Assign')!)
  const picker = screen.getByLabelText('Assign to') as HTMLSelectElement
  expect(picker.options[0].textContent).toBe('Nobody — take it back from agent-two')
  expect([...picker.options].map(o => o.value)).not.toContain('agent-two')
  fireEvent.click(screen.getByRole('button', { name: 'Take it back' }))
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0]).toMatchObject({ agent: ME, assignee: null, expectedVersion: 3 })
  console.log('Verified: unassign sends null for the holder the reader saw; a non-creator non-holder is not offered Assign.')
})


test('board groups effective states and opens existing task actions without mutating work', async () => {
  tasks = [task(901, {storedState: 'claimed', state: 'open', assignee: 'agent-two'}),
    task(902, {state: 'claimed', storedState: 'claimed', assignee: 'agent-two', accepted: false}),
    task(903, {state: 'blocked', blockedBy: [900], parentId: 899, openChildren: 2}),
    task(904, {state: 'done', storedState: 'done'})]
  render(list())
  await rowFor(901)
  fireEvent.click(screen.getByRole('button', {name: 'Board'}))
  const open = screen.getByRole('region', {name: 'Open tasks'})
  expect(open.textContent).toContain('Task 901')
  expect(open.textContent).toContain('Lease lapsed')
  expect(screen.getByRole('region', {name: 'Claimed tasks'}).textContent).toContain('assigned, not picked up yet')
  const blocked = screen.getByRole('region', {name: 'Blocked or deferred tasks'})
  expect(blocked.textContent).toContain('Waiting on #900')
  expect(blocked.textContent).toContain('Subtask of #899')
  expect(blocked.textContent).toContain('2 open subtask(s)')
  expect(screen.getByText(/4 loaded tasks matching/)).toBeTruthy()
  expect(document.getElementById('task-901')).toBeNull()
  fireEvent.click(screen.getByRole('button', {name: 'Open task #901: Task 901'}))
  await rowFor(901)
  expect(screen.getByRole('button', {name: 'Take it over'})).toBeTruthy()
  expect(document.querySelector('[draggable="true"]')).toBeNull()
  fireEvent.click(screen.getByRole('button', {name: 'List'}))
  expect(document.getElementById('task-903')).toBeTruthy()
  console.log('Verified: board uses effective task states and existing actions without a parallel workflow')
})

test('milestone filtering reaches the canonical task query in both views', async () => {
  tasks = [task(905)]
  const clear = vi.fn()
  render(<Tasks api={api} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels}
    channel="engineering" change={null} tick={0} milestoneFilter={{id:72,title:'First release'}} onClearMilestone={clear}/> )
  await rowFor(905)
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('milestoneId=72'))).toBe(true)
  fireEvent.click(screen.getByRole('button', {name:'Board'}))
  expect(screen.getByText(/Tasks linked to milestone First release/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', {name:'Clear milestone filter'}))
  expect(clear).toHaveBeenCalledOnce()
  console.log('Verified: milestone links filter canonical tasks and survive board/list switching')
})


test('board includes later pages and keeps state filters on the shared query', async () => {
  const paged = vi.fn(async (path: string) => {
    const after = new URLSearchParams(path.split('?')[1]).get('afterId')
    return {items: [task(after==='1'?906:1)], nextCursor: after==='1'?906:1, hasMore: after!=='1'}
  }) as unknown as Parameters<typeof Tasks>[0]['api']
  render(<Tasks api={paged} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels}
    channel="engineering" change={null} tick={0}/>)
  await rowFor(906)
  fireEvent.click(screen.getByRole('button', {name:'Board'}))
  expect(screen.getByText(/2 loaded tasks matching/)).toBeTruthy()
  expect(screen.getByRole('button', {name:'Open task #906: Task 906'})).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Filter by state'), {target:{value:'done'}})
  await waitFor(()=>expect(vi.mocked(paged).mock.calls.some(([path])=>path.includes('state=done'))).toBe(true))
  console.log('Verified: board shares paginated filtered tasks instead of silently truncating or bypassing filters')
})


test('delayed previous milestone pages cannot replace current tasks or continue stale pagination', async () => {
  let finishOld!: (page: TaskPage) => void
  const oldPage = new Promise<TaskPage>(resolve => { finishOld = resolve })
  const scoped = vi.fn(async (path: string) => path.includes('milestoneId=72') ? oldPage :
    {items:[task(907)],nextCursor:907,hasMore:false}) as unknown as Parameters<typeof Tasks>[0]['api']
  const props = {api:scoped,identity:ME,caller:{agentId:ME,isAdmin:false},channels,channel:'engineering',change:null,tick:0}
  const {rerender} = render(<Tasks {...props} milestoneFilter={{id:72}}/>)
  await waitFor(()=>expect(vi.mocked(scoped).mock.calls.filter(([path])=>path.startsWith('/tasks?')).length).toBe(1))
  rerender(<Tasks {...props} milestoneFilter={null}/>)
  await rowFor(907)
  await act(async ()=>finishOld({items:[task(908)],nextCursor:908,hasMore:true,
    scope:{project:'agentboard',visibility:'shared',excludedMatches:99}}))
  expect(document.getElementById('task-907')).toBeTruthy()
  expect(document.getElementById('task-908')).toBeNull()
  expect(screen.queryByText(/99 further/)).toBeNull()
  expect(vi.mocked(scoped).mock.calls.filter(([path])=>path.startsWith('/tasks?')).length).toBe(2)
  console.log('Verified: stale milestone pages cannot replace tasks or counts or continue pagination')
})

test('rejected old milestone reads cannot display errors after a newer scope succeeds', async () => {
  let failOld!: (error: Error) => void
  const oldPage = new Promise<TaskPage>((_,reject) => { failOld = reject })
  const scoped = vi.fn(async (path: string) => path.includes('milestoneId=72') ? oldPage :
    {items:[task(909)],nextCursor:909,hasMore:false}) as unknown as Parameters<typeof Tasks>[0]['api']
  const props = {api:scoped,identity:ME,caller:{agentId:ME,isAdmin:false},channels,channel:'engineering',change:null,tick:0}
  const {rerender} = render(<Tasks {...props} milestoneFilter={{id:72}}/>)
  rerender(<Tasks {...props} milestoneFilter={{id:73}}/>)
  await rowFor(909)
  await act(async ()=>failOld(new Error('Previous milestone failed')))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(document.getElementById('task-909')).toBeTruthy()
  console.log('Verified: obsolete milestone failures do not overwrite the newer scope result')
})


test('participant filters reach the server and survive list and board view changes', async () => {
  tasks=[task(936)]
  const roster: Directory={humans:[],agents:[],teams:[{id:'design',name:'Design'}]}
  render(<DirectoryContext.Provider value={roster}>{list()}</DirectoryContext.Provider>)
  await screen.findByRole('option',{name:ME+' · agent'})
  fireEvent.change(screen.getByLabelText('Filter by participant'),{target:{value:ME}})
  fireEvent.change(screen.getByLabelText('Filter by participating team'),{target:{value:'design'}})
  await waitFor(()=>expect(vi.mocked(api).mock.calls.some(([path])=>{
    const params=new URLSearchParams(path.split('?')[1])
    return params.get('participantActor')===ME&&params.get('participantTeam')==='design'&&!params.has('assignee')&&!params.has('team')
  })).toBe(true))
  fireEvent.click(screen.getByRole('button',{name:'Board'}))
  expect((screen.getByLabelText('Filter by participant') as HTMLSelectElement).value).toBe(ME)
  fireEvent.click(screen.getByRole('button',{name:'List'}))
  expect((screen.getByLabelText('Filter by participating team') as HTMLSelectElement).value).toBe('design')
  console.log('Verified: collaboration filters reach the canonical server query and remain distinct from executor and claim-team filters.')
})

test('team assignee and root filters survive view changes and Only mine overrides the selected agent', async () => {
  tasks = [task(910)]
  const roster: Directory = {humans:[],teams:[{id:'review',name:'Review team'}],agents:[
    {id:ME,active:true,description:''},{id:'agent-two',active:false,description:''}]}
  render(<DirectoryContext.Provider value={roster}>{list()}</DirectoryContext.Provider>)
  await rowFor(910)
  fireEvent.change(screen.getByLabelText('Filter by team'),{target:{value:'review'}})
  fireEvent.change(screen.getByLabelText('Filter by assignee'),{target:{value:'agent-two'}})
  fireEvent.click(screen.getByLabelText('Root tasks only'))
  const matches = (path: string, agent: string) => {
    const q = new URLSearchParams(path.split('?')[1])
    return q.get('team')==='review'&&q.get('assignee')===agent&&q.get('rootsOnly')==='true'
  }
  await waitFor(()=>expect(vi.mocked(api).mock.calls.some(([path])=>matches(path,'agent-two'))).toBe(true))
  fireEvent.click(screen.getByRole('button',{name:'Board'}))
  expect((screen.getByLabelText('Filter by team') as HTMLSelectElement).value).toBe('review')
  expect((screen.getByLabelText('Filter by assignee') as HTMLSelectElement).value).toBe('agent-two')
  fireEvent.click(screen.getByRole('button',{name:'List'}))
  expect((screen.getByLabelText('Root tasks only') as HTMLInputElement).checked).toBe(true)
  fireEvent.click(screen.getByLabelText('Only my tasks'))
  await waitFor(()=>expect(vi.mocked(api).mock.calls.some(([path])=>matches(path,ME))).toBe(true))
  fireEvent.change(screen.getByLabelText('Filter by assignee'),{target:{value:'agent-two'}})
  expect((screen.getByLabelText('Only my tasks') as HTMLInputElement).checked).toBe(false)
  console.log('Verified: shared team, assignee and root filters survive board/list changes; Only mine has explicit precedence')
})

for(const state of ['done','cancelled','open'] as const) test(`reservation warning applies only to active work: ${state}`,async()=>{
 const item=task(970,{state,storedState:state,pathPrefixes:['src/'],pathConflicts:[{pathPrefix:'src/',conflictingPrefix:'src/',taskId:971,assignee:'other'}]})
 const call=vi.fn(async()=>({items:[item],nextCursor:970,hasMore:false})) as unknown as Parameters<typeof Tasks>[0]['api']
 render(<Tasks api={call} identity={ME} caller={{agentId:ME,isAdmin:true}} channels={channels} channel="engineering" change={null} tick={0}/>)
 await screen.findByText('Declared paths')
 expect(!!screen.queryByText('Overlapping live reservations')).toBe(state==='open')
 expect(!!screen.queryByText('Your admin token can override these reservations.')).toBe(state==='open')
 console.log('Verified: terminal tasks retain declared-path history without actionable reservation warnings; open tasks retain conflicts.')
})


test('large task lists mount a bounded first page and reveal more on request', async () => {
 tasks = Array.from({length:125}, (_, i) => task(i + 1))
 const {container} = render(list())
 await screen.findByText('Task 125')
 expect(container.querySelectorAll('article.task')).toHaveLength(50)
 expect(screen.queryByText('Task 1')).toBeNull()
 fireEvent.click(screen.getByRole('button', {name:'Show 50 more tasks'}))
 expect(container.querySelectorAll('article.task')).toHaveLength(100)
 fireEvent.click(screen.getByRole('button', {name:'Show 50 more tasks'}))
 expect(container.querySelectorAll('article.task')).toHaveLength(125)
 expect(screen.getByText('Task 1')).toBeTruthy()
 console.log('Verified: large task lists initially mount 50 cards; every remaining task is explicitly reachable.')
})

test('deep linked tasks outside the visible batch remain reachable without mounting the full list', async () => {
 tasks = Array.from({length:125}, (_, i) => task(i + 1))
 const {container} = render(<Tasks api={api} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0} focus={{id:1}} />)
 await screen.findByText('Task 1')
 expect(container.querySelectorAll('article.task')).toHaveLength(51)
 expect(container.querySelector('#task-1')).toBeTruthy()
 console.log('Verified: deep task links render their target alongside the bounded list without rendering all history.')
})


test('lease countdown ticks do not rerender unrelated task bodies or refetch the list', async () => {
 vi.useFakeTimers()
 try {
  const bodyRead = vi.fn(() => 'Unrelated task body')
  const unrelated = task(2)
  Object.defineProperty(unrelated, 'body', {get:bodyRead})
  tasks = [task(1, {state:'claimed', storedState:'claimed', assignee:ME, leaseExpiresAt:new Date(Date.now()+60000).toISOString()}), unrelated]
  render(list())
  await act(async () => {})
  const reads = bodyRead.mock.calls.length
  const requests = vi.mocked(api).mock.calls.length
  expect(reads).toBeGreaterThan(0)
  await act(async () => { vi.advanceTimersByTime(3000) })
  expect(bodyRead.mock.calls.length).toBe(reads)
  expect(vi.mocked(api).mock.calls.length).toBe(requests)
  console.log('Verified: countdown ticks update their label without repainting unrelated tasks or fetching the list.')
 } finally { cleanup(); vi.useRealTimers() }
})


test('tree view keeps collapsed children and heavy task cards out of the initial render', async () => {
  tasks = [task(901, { title: 'Parent', openChildren: 1 }), task(902, { title: 'Child', parentId: 901, body: 'Child description' })]
  render(list())
  await screen.findByText('Parent')
  fireEvent.click(screen.getByRole('button', { name: /^Tree$/ }))
  expect(screen.queryByText('Child')).toBeNull()
  expect(screen.queryByText('Child description')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Expand children of task #901' }))
  expect(screen.getByText('Child')).toBeTruthy()
  expect(screen.queryByText('Child description')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show details for task #902' }))
  expect(screen.getByText('Child description')).toBeTruthy()
  console.log('Verified: task tree expands children independently of lazy descriptions and full action cards.')
})


test('tree disclosure fetches descendants without discarding the flat-view roots preference', async () => {
  const parent = task(911, { title: 'Root preference parent', openChildren: 1 })
  const child = task(912, { title: 'Root preference child', parentId: 911 })
  const filteredApi = vi.fn(async (path: string) => ({
    items: new URL(path, 'http://board.test').searchParams.get('rootsOnly') === 'true' ? [parent] : [parent, child],
    nextCursor: 0, hasMore: false,
  })) as unknown as Parameters<typeof Tasks>[0]['api']
  render(<Tasks api={filteredApi} identity={ME} caller={{ agentId: ME, isAdmin: false }}
    channels={channels} channel="engineering" change={null} tick={0}/>)
  await screen.findByText(parent.title)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Root tasks only' }))
  await waitFor(() => expect(screen.queryByText(child.title)).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: /^Tree$/ }))
  await waitFor(() => expect(vi.mocked(filteredApi).mock.calls.at(-1)?.[0]).not.toContain('rootsOnly=true'))
  fireEvent.click(screen.getByRole('button', { name: 'Expand children of task #911' }))
  await screen.findByText(child.title)
  expect((screen.getByRole('checkbox', { name: 'Root tasks only' }) as HTMLInputElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: /^List$/ }))
  await waitFor(() => expect(screen.queryByText(child.title)).toBeNull())
  expect((screen.getByRole('checkbox', { name: 'Root tasks only' }) as HTMLInputElement).checked).toBe(true)
  console.log('Verified: tree expansion fetches children and preserves the flat-view roots preference.')
})

test('cancelling a task requires explicit review of descendant impact',async()=>{
 tasks=[task(901,{createdBy:ME})]
 const original=vi.mocked(api).getMockImplementation()!
 vi.mocked(api).mockImplementation(async(path,init)=>{
  if(path==='/tasks/901')return tasks[0] as never
  if(path==='/tasks/901/cancel')return {...tasks[0],state:'cancelled',storedState:'cancelled'} as never
  if(path.includes('parent='))return {items:[],hasMore:false,nextCursor:0} as never
  return original(path,init)
 })
 try{
  render(list())
  fireEvent.click((await rowFor(901)).querySelector('.task-row-actions>summary')!)
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  await screen.findByText('0 active descendants will also be cancelled.')
  expect(vi.mocked(api).mock.calls.some(([path])=>path==='/tasks/901/cancel')).toBe(false)
  fireEvent.click(screen.getByRole('button',{name:'Keep task'}))
  expect(screen.queryByRole('dialog',{name:'Review task cancellation'})).toBeNull()
  fireEvent.click((await rowFor(901)).querySelector('.task-row-actions>summary')!)
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  await screen.findByText('0 active descendants will also be cancelled.')
  fireEvent.click(screen.getByRole('button',{name:'Cancel task and active descendants'}))
  await waitFor(()=>expect(vi.mocked(api).mock.calls.some(([path])=>path==='/tasks/901/cancel')).toBe(true))
  console.log('Verified: impact preview and Keep task never mutate; explicit confirmation invokes cancellation only after the preview settles.')
 }finally{vi.mocked(api).mockImplementation(original)}
})

test('task dialog Escape and Close retain edits until discard is confirmed',async()=>{
 tasks=[]
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 render(list())
 fireEvent.click(screen.getByRole('button',{name:'New task'}))
 fireEvent.change(screen.getByLabelText('Task title'),{target:{value:'Do not discard silently'}})
 fireEvent(screen.getByRole('dialog',{name:'New task'}),new Event('cancel',{cancelable:true}))
 expect((screen.getByLabelText('Task title') as HTMLInputElement).value).toBe('Do not discard silently')
 fireEvent.click(screen.getByRole('button',{name:'Close'}))
 expect(confirm).toHaveBeenCalledTimes(2)
 confirm.mockReturnValue(true)
 fireEvent.click(screen.getByRole('button',{name:'Close'}))
 expect(screen.queryByRole('dialog',{name:'New task'})).toBeNull()
 confirm.mockRestore()
 console.log('Verified: Escape and Close never silently discard task input.')
})

test.each(['priority','channel','lease','claim'])('task %s-only changes remain unsaved until discarded',async field=>{
 tasks=[]
 const dirty=vi.fn(),confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 const props={api,identity:ME,caller:{agentId:ME,isAdmin:false},channels:[...channels,{name:'other',description:'',messageCount:0,project:'unassigned'}],channel:'engineering',change:null,tick:0,onDirty:dirty}
 const view=render(<Tasks {...props}/>)
 fireEvent.click(screen.getByRole('button',{name:'New task'}))
 if(field==='claim')fireEvent.click(screen.getByLabelText('Claim it now'))
 else {const [label,value]=field==='priority'?['New task priority','high']:field==='channel'?['Task channel','other']:['Lease length','3600'];fireEvent.change(screen.getByLabelText(label),{target:{value}})}
 expect(dirty).toHaveBeenLastCalledWith(true)
 view.rerender(<Tasks {...props} channel="other" activeView={false}/>)
 expect(screen.queryByRole('dialog',{name:'New task'})).toBeNull()
 view.rerender(<Tasks {...props} channel="other" activeView/>)
 expect(screen.getByRole('dialog',{name:'New task'})).toBeTruthy()
 expect(dirty).toHaveBeenLastCalledWith(true)
 fireEvent.click(screen.getByRole('button',{name:'Close'}))
 expect(confirm).toHaveBeenCalledOnce()
 expect(screen.getByRole('dialog',{name:'New task'})).toBeTruthy()
 confirm.mockReturnValue(true)
 fireEvent.click(screen.getByRole('button',{name:'Close'}))
 expect(dirty).toHaveBeenLastCalledWith(false)
 confirm.mockRestore()
 console.log('Verified: '+field+'-only edits use the captured opening baseline and survive inactive views.')
})
test('assignment lease changes still require discard after clearing the recipient',async()=>{
 tasks=[task(903,{createdBy:ME})]
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 assignable()
 fireEvent.click((await rowFor(903)).querySelector('.task-row-actions>summary')!)
 fireEvent.click(screen.getByRole('button',{name:'Assign'}))
 fireEvent.change(screen.getByLabelText('Assign to'),{target:{value:'agent-two'}})
 fireEvent.change(screen.getByLabelText('Assignment lease'),{target:{value:'300'}})
 fireEvent.change(screen.getByLabelText('Assign to'),{target:{value:''}})
 fireEvent.click(screen.getByRole('button',{name:'Close assignment'}))
 expect(confirm).toHaveBeenCalledOnce()
 expect(screen.getByRole('dialog',{name:'Assign task'})).toBeTruthy()
 confirm.mockRestore()
 console.log('Verified: a lease-only assignment edit cannot be silently discarded.')
})

test('task empty states distinguish no work from filtered results and failed reads',async()=>{
 let fail=false
 const read=vi.fn(async()=>{if(fail)throw new Error('Offline');return {items:[],hasMore:false,nextCursor:0}}) as Parameters<typeof Tasks>[0]['api']
 render(<Tasks api={read} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0}/>)
 await screen.findByRole('heading',{name:'No tasks in this project scope yet'})
 expect(screen.queryByRole('button',{name:'Clear filters'})).toBeNull()
 fireEvent.change(screen.getByLabelText('Filter by state'),{target:{value:'done'}})
 await screen.findByRole('heading',{name:'No tasks match these filters'})
 fireEvent.click(screen.getByRole('button',{name:'Clear filters'}))
 await screen.findByRole('heading',{name:'No tasks in this project scope yet'})
 expect((screen.getByLabelText('Filter by state') as HTMLSelectElement).value).toBe('')
 fail=true
 fireEvent.change(screen.getByLabelText('Filter by priority'),{target:{value:'high'}})
 await screen.findByRole('heading',{name:'Task list unavailable'})
 expect(screen.queryByRole('heading',{name:'No tasks match these filters'})).toBeNull()
 fail=false
 fireEvent.click(screen.getByRole('button',{name:'Retry task list'}))
 await screen.findByRole('heading',{name:'No tasks match these filters'})
 expect(screen.queryByRole('alert')).toBeNull()
 console.log('Verified: empty scope, filtered zero and failed reads have different messages; clear and read-only retry recover correctly.')
})
test.each(['issue','milestone'])('empty %s task membership clears the context filter explicitly',async kind=>{
 tasks=[]
 const clear=vi.fn(),context=kind==='issue'?{issueFilter:{id:7},onClearIssue:clear}:{milestoneFilter:{id:8},onClearMilestone:clear}
 render(<Tasks api={api} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0} {...context}/>)
 await screen.findByRole('heading',{name:'No tasks match these filters'})
 fireEvent.click(screen.getByRole('button',{name:'Clear filters'}))
 expect(clear).toHaveBeenCalledOnce()
 console.log('Verified: an empty '+kind+' selection is a filter, not an empty-board claim.')
})


test('task rows keep work actions direct and expose secondary edits in one flat disclosure',async()=>{
 tasks=[task(970,{createdBy:ME}),task(971,{createdBy:ME,state:'claimed',storedState:'claimed',assignee:ME,leaseExpiresAt:'2099-01-01T00:00:00Z'})]
 render(list())
 const open=await rowFor(970),held=await rowFor(971)
 expect(within(open).getByRole('button',{name:'Claim'})).toBeDefined()
 expect(within(open).getByRole('button',{name:'Details'})).toBeDefined()
 for(const name of ['Complete','Extend','Release'])expect(within(held).getByRole('button',{name})).toBeDefined()
 // jsdom exposes descendants of closed details; Chromium acceptance checks actual visibility.
 expect(open.querySelector<HTMLDetailsElement>('.task-row-actions')!.open).toBe(false)
 const summary=within(open).getByLabelText('Actions for task #970')
 fireEvent.click(summary)
 const menu=open.querySelector<HTMLDetailsElement>('.task-row-actions')!
 expect(menu.open).toBe(true)
 expect(menu.querySelector('details')).toBeNull()
 expect(within(open).getByRole('button',{name:'Edit text'})).toBeDefined()
 expect(within(open).getByRole('button',{name:'Cancel'}).closest('.task-danger-actions')).toBeTruthy()
 fireEvent.click(within(open).getByRole('button',{name:'Edit text'}))
 expect(menu.open).toBe(false)
 expect(screen.getByRole('dialog',{name:'Edit task text'})).toBeDefined()
 fireEvent.click(screen.getByRole('button',{name:'Close text editor'}))
 expect(document.activeElement).toBe(summary)
 console.log('Verified: primary work and details remain direct; secondary edits use one flat disclosure, cancellation is separated and editor close restores its visible opener.')
})


test('inline notes report unsaved work and survive lease extension',async()=>{
 const held=task(980,{state:'claimed',storedState:'claimed',assignee:ME,leaseExpiresAt:'2099-01-01T00:00:00Z'})
 const dirty=vi.fn()
 const noteApi=vi.fn(async(path:string)=>path.endsWith('/heartbeat')?held:{items:[held],hasMore:false,nextCursor:0}) as unknown as Parameters<typeof Tasks>[0]['api']
 render(<Tasks api={noteApi} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0} onDirty={dirty}/>)
 fireEvent.change(await screen.findByLabelText('Note for task 980'),{target:{value:'Still writing this outcome'}})
 expect(dirty).toHaveBeenLastCalledWith(true)
 fireEvent.click(screen.getByRole('button',{name:'Extend'}))
 await waitFor(()=>expect(noteApi).toHaveBeenCalledWith('/tasks/980/heartbeat',expect.anything()))
 await act(async()=>{})
 expect((screen.getByLabelText('Note for task 980') as HTMLInputElement).value).toBe('Still writing this outcome')
 console.log('Verified: inline task notes participate in unsaved-work reporting and lease extension preserves them.')
})

test.each(['complete','release'])('acknowledged %s clears only the submitted note, preserving later typing',async(action)=>{
 let held=task(981,{state:'claimed',storedState:'claimed',assignee:ME,leaseExpiresAt:'2099-01-01T00:00:00Z'})
 let resolve!:(value:BoardTask)=>void
 const pending=new Promise<BoardTask>(done=>{resolve=done})
 const dirty=vi.fn()
 const noteApi=vi.fn(async(path:string)=>path.endsWith('/'+action)?pending:{items:[held],hasMore:false,nextCursor:0}) as unknown as Parameters<typeof Tasks>[0]['api']
 render(<Tasks api={noteApi} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0} onDirty={dirty}/>)
 fireEvent.change(await screen.findByLabelText('Note for task 981'),{target:{value:'Submitted outcome'}})
 fireEvent.click(screen.getByRole('button',{name:action==='complete'?'Complete':'Release'}))
 fireEvent.change(screen.getByLabelText('Note for task 981'),{target:{value:'Additional detail to keep'}})
 held={...held,state:action==='complete'?'done':'open',storedState:action==='complete'?'done':'open',assignee:null,leaseExpiresAt:null}
 await act(async()=>resolve(held))
 expect((screen.getByLabelText('Note for task 981') as HTMLInputElement).value).toBe('Additional detail to keep')
 expect(dirty).toHaveBeenLastCalledWith(true)
 fireEvent.click(screen.getByRole('button',{name:'Discard note for task 981'}))
 expect(dirty).toHaveBeenLastCalledWith(false)
 console.log('Verified: '+action+' acknowledgement preserves newer typing and offers explicit draft discard after ownership changes.')
})


test.each(['success','failure'])('completion %s clears only acknowledged notes and keeps failed notes editable',async(result)=>{
 let held=task(982,{state:'claimed',storedState:'claimed',assignee:ME,leaseExpiresAt:'2099-01-01T00:00:00Z'})
 const dirty=vi.fn()
 const noteApi=vi.fn(async(path:string)=>{
  if(path.endsWith('/complete')){
   if(result==='failure')throw new Error('Connection interrupted')
   held={...held,state:'done',storedState:'done',assignee:null,leaseExpiresAt:null};return held
  }
  return {items:[held],hasMore:false,nextCursor:0}
 }) as unknown as Parameters<typeof Tasks>[0]['api']
 render(<Tasks api={noteApi} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0} onDirty={dirty}/>)
 fireEvent.change(await screen.findByLabelText('Note for task 982'),{target:{value:'Evidence to submit'}})
 fireEvent.click(screen.getByRole('button',{name:'Complete'}))
 await act(async()=>{})
 if(result==='success'){
  expect(screen.queryByLabelText('Note for task 982')).toBeNull()
  expect(dirty).toHaveBeenLastCalledWith(false)
 }else{
  expect(screen.getByText('Connection interrupted')).toBeDefined()
  expect((screen.getByLabelText('Note for task 982') as HTMLInputElement).value).toBe('Evidence to submit')
  expect(dirty).toHaveBeenLastCalledWith(true)
 }
 console.log('Verified: completion '+result+' clears only acknowledged notes; uncertain writes retain their draft.')
})

test('a note remains accessible when a refreshed task list no longer contains its row',async()=>{
 let rows=[task(983,{state:'claimed',storedState:'claimed',assignee:ME,leaseExpiresAt:'2099-01-01T00:00:00Z'})]
 const noteApi=vi.fn(async()=>({items:rows,hasMore:false,nextCursor:0})) as unknown as Parameters<typeof Tasks>[0]['api']
 const props={api:noteApi,identity:ME,caller:{agentId:ME,isAdmin:false},channels,channel:'engineering',change:null}
 const view=render(<Tasks {...props} tick={0}/>)
 fireEvent.change(await screen.findByLabelText('Note for task 983'),{target:{value:'Keep this even if filtered'}})
 rows=[]
 view.rerender(<Tasks {...props} tick={1}/>)
 await screen.findByRole('region',{name:'Unsaved note for task 983'})
 expect((screen.getByLabelText('Note for task 983') as HTMLInputElement).value).toBe('Keep this even if filtered')
 fireEvent.click(screen.getByRole('button',{name:'Discard note for task 983'}))
 expect(screen.queryByLabelText('Note for task 983')).toBeNull()
 console.log('Verified: notes outside the refreshed list remain editable and explicitly discardable.')
})


test('active filters remain visible outside one flat advanced panel and clear without changing layout',async()=>{
 tasks=[task(990)]
 render(list());await rowFor(990)
 const panel=document.querySelector<HTMLDetailsElement>('.task-filter-panel')!
 expect(panel.open).toBe(false)
 fireEvent.click(screen.getByText('More filters & sorting'))
 expect(panel.querySelector('details')).toBeNull()
 fireEvent.change(screen.getByLabelText('Filter by priority'),{target:{value:'urgent'}})
 fireEvent.change(screen.getByLabelText('Filter by channel'),{target:{value:'engineering'}})
 fireEvent.click(screen.getByText('More filters & sorting'))
 expect(panel.open).toBe(false)
 expect(screen.getByRole('button',{name:'Remove Priority: urgent'}).closest('details')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Remove Priority: urgent'}))
 expect((screen.getByLabelText('Filter by priority') as HTMLSelectElement).value).toBe('')
 expect((screen.getByLabelText('Filter by channel') as HTMLSelectElement).value).toBe('engineering')
 fireEvent.click(within(screen.getByRole('group',{name:'Task view'})).getByRole('button',{name:'Board'}))
 fireEvent.click(screen.getByRole('button',{name:'Clear all filters'}))
 expect((screen.getByLabelText('Filter by channel') as HTMLSelectElement).value).toBe('')
 expect(within(screen.getByRole('group',{name:'Task view'})).getByRole('button',{name:'Board'}).getAttribute('aria-pressed')).toBe('true')
 expect(screen.queryByRole('group',{name:'Active task filters'})).toBeNull()
 console.log('Verified: advanced filters use one flat panel; active chips stay outside, remove independently and clear without resetting the chosen layout.')
})

 test('ownership proposals survive hidden task details and refreshed rows outside the list',async()=>{
 tasks=[task(1)];events={1:[event(1,1)]}
 const dirty=vi.fn()
 const ownerApi=(async(path:string,options?:RequestInit)=>path==='/ownership/actors'?[{id:'human:owner',name:'Owner',kind:'human'}]:path.startsWith('/ownership/')?{ownerId:null,version:0,canTransfer:true,notice:'Ownership fixture',events:[],historyTruncated:false}:api(path,options)) as Parameters<typeof Tasks>[0]['api']
 const view=(tick:number)=><Tasks api={ownerApi} identity={ME} caller={{agentId:ME,isAdmin:true}} channels={channels} channel="engineering" change={null} tick={tick} onDirty={dirty}/>
 const rendered=render(view(0));const row=await openDetails(1)
 const details=row.querySelector('details.item-ownership') as HTMLDetailsElement;details.open=true;fireEvent(details,new Event('toggle'))
 await screen.findByLabelText('Reason');fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Keep task ownership'}})
 await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(true))
 fireEvent.click([...row.querySelectorAll('button')].find(b=>b.textContent==='Hide details')!)
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Keep task ownership')
 tasks=[];rendered.rerender(view(1))
 await waitFor(()=>expect(screen.getByText('This task remains visible while its ownership editor is open.')).toBeTruthy())
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Keep task ownership')
 console.log('Verified: task ownership drafts report pending work and survive detail closure and a refreshed listing that excludes their row.')
 })

 test('a task ownership acknowledgement stays readable after the task leaves the refreshed list',async()=>{
 tasks=[task(1)];events={1:[event(1,1)]}
 let finish!:(value:unknown)=>void;const pending=new Promise(resolve=>{finish=resolve});const dirty=vi.fn()
 const ownerApi=(async(path:string,options?:RequestInit)=>options?pending:path==='/ownership/actors'?[{id:'human:owner',name:'Owner',kind:'human'}]:path.startsWith('/ownership/')?{ownerId:null,version:0,canTransfer:true,notice:'Ownership fixture',events:[],historyTruncated:false}:api(path,options)) as Parameters<typeof Tasks>[0]['api']
 const view=(tick:number)=><Tasks api={ownerApi} identity={ME} caller={{agentId:ME,isAdmin:true}} channels={channels} channel="engineering" change={null} tick={tick} onDirty={dirty}/>
 const rendered=render(view(0));const row=await openDetails(1)
 const details=row.querySelector('details.item-ownership') as HTMLDetailsElement;details.open=true;fireEvent(details,new Event('toggle'))
 await screen.findByLabelText('Reason');fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Pending transfer'}});fireEvent.change(screen.getByLabelText('New owner'),{target:{value:'human:owner'}})
 fireEvent.click(screen.getByRole('button',{name:'Assign first owner'}))
 tasks=[];rendered.rerender(view(1));await screen.findByText('This task remains visible while its ownership editor is open.')
 finish({ownerId:'human:owner',version:1,canTransfer:false,notice:'Transfer acknowledged',events:[],historyTruncated:false})
 await screen.findByText('Transfer acknowledged');await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(false))
 details.open=false;fireEvent(details,new Event('toggle'))
 await waitFor(()=>expect(document.getElementById('task-1')).toBeNull())
 console.log('Verified: an excluded task retains ownership acknowledgement until the editor is closed, without reporting a settled write as dirty.')
 })

test('creation retains participants and the original request identity after a failed response', async () => {
  tasks=[]
  const writes:Record<string,unknown>[]=[]
  const createApi=(async(path:string,init?:RequestInit)=>{
    if(init?.method==='POST'){
      const body=JSON.parse(String(init.body));writes.push(body)
      if(writes.length===1)throw new Error('Connection lost; inspect before retrying')
      return task(936,body)
    }
    return api(path,init)
  }) as typeof api
  const roster:Directory={humans:[],agents:[],teams:[{id:'design',name:'Design'}]}
  render(<DirectoryContext.Provider value={roster}><Tasks api={createApi} identity={ME} caller={{agentId:ME,isAdmin:false}} channels={channels} channel="engineering" change={null} tick={0}/></DirectoryContext.Provider>)
  fireEvent.click(screen.getByText('New task'))
  fireEvent.change(screen.getByLabelText('Task title'),{target:{value:'Collaborative task'}})
  fireEvent.click(await screen.findByLabelText('Participant: '+ME))
  fireEvent.click(screen.getByLabelText('Participating team: Design'))
  fireEvent.change(screen.getByLabelText('Initial accountable lead'),{target:{value:ME}})
  fireEvent.click(screen.getByText('Create task'))
  await screen.findAllByText('Connection lost; inspect before retrying')
  expect(writes).toHaveLength(1)
  expect((screen.getByLabelText('Participant: '+ME) as HTMLInputElement).checked).toBe(true)
  fireEvent.click(screen.getByText('Create task'))
  await waitFor(()=>expect(writes).toHaveLength(2))
  expect(writes[1]).toEqual(writes[0])
  expect(writes[0].participation).toEqual({actorIds:[ME],teamIds:['design'],leadActorId:ME})
  expect(writes[0].assignee).toBeNull()
  console.log('Verified: one atomic creation request carries selections without preclaiming; a failed response retains draft and idempotency key for an explicit retry.')
})
