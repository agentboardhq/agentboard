// What the board is allowed to say it observed.
//
// These are not tests of a formatter. Every one of them is about a claim the overview could make and
// must not: that a quiet agent has stopped, that a stopped one is still working, that an unreported
// model is a default, that a revoked token's unreleased work belongs to nobody. Each of those reads as
// a perfectly ordinary row on screen, which is exactly why none of them is visible in a type check.
import { expect, test } from 'vitest'
import { observe } from './observed'
import type { BoardTask, Message, RosterAgent } from './api'

const HOUR = 3600_000
const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString()

const agent = (id: string, over: Partial<RosterAgent> = {}): RosterAgent =>
  ({ id, description: id, teams: [], roles: [], lastSeenAt: at(1), active: false, ...over })

const task = (id: number, over: Partial<BoardTask> = {}): BoardTask => ({
  id, channel: 'engineering', title: 'Task ' + id, body: '', state: 'open', storedState: 'open',
  assignee: null, lastAssignee: null, leaseExpiresAt: null, createdBy: 'nobody', clientTaskId: 't' + id,
  version: 1, createdAt: at(50), updatedAt: at(50), closedBy: null, closedAt: null, note: null,
  pathPrefixes: [], pathConflicts: [], ...over,
})
/** The shape the API reports for a claim whose holder stopped heartbeating: effective state `open`,
 *  stored state still `claimed`, assignee still named. */
const lapsed = (id: number, holder: string, hoursAgo = 3) => task(id, {
  state: 'open', storedState: 'claimed', assignee: holder, lastAssignee: holder,
  leaseExpiresAt: at(hoursAgo), updatedAt: at(hoursAgo + 1),
})
const held = (id: number, holder: string) => task(id, {
  state: 'claimed', storedState: 'claimed', assignee: holder, lastAssignee: holder,
  leaseExpiresAt: new Date(Date.now() + HOUR).toISOString(),
})

const message = (id: number, sender: string, over: Partial<Message> = {}): Message => ({
  id, channel: 'engineering', sender, recipient: null, body: 'Message ' + id, kind: 'message',
  replyTo: null, clientMessageId: 'c' + id, createdAt: at(4), resolvedAt: null, resolvedBy: null,
  references: null, ...over,
})
const bal = (id: number, sender: string, body: string, hoursAgo: number): Message =>
  message(id, sender, { body, format: 'bal', rendered: 'Rendered by the server.', createdAt: at(hoursAgo) })

const whole = { messages: 0, oldestAt: null, complete: true }
const find = (result: ReturnType<typeof observe>, id: string) => result.agents.find(a => a.id === id)!

/// THE FINDING THIS VIEW EXISTS FOR. A lapsed lease is the one thing here the board knows rather than
/// infers -- it set the deadline itself -- and AGENTS.md prices the alternative: "a lease that lapses
/// silently costs the next agent a diagnosis". Merging it into the same term as an agent that simply
/// went quiet would hide the single actionable row behind the ones nobody can act on.
test('an agent that stopped holding work is distinguishable from one that merely went quiet', () => {
  const result = observe([agent('holder'), agent('quiet-one')], [lapsed(7, 'holder')],
    [message(1, 'quiet-one')], whole)

  expect(find(result, 'holder').observed).toBe('lease-lapsed')
  expect(find(result, 'holder').lapsed.map(t => t.id)).toEqual([7])
  expect(find(result, 'quiet-one').observed).toBe('quiet')
  expect(find(result, 'quiet-one').lapsed, 'a quiet agent is holding nothing').toEqual([])
  // ...and the one somebody has to act on is first, whatever order the roster arrived in.
  expect(result.agents[0].id).toBe('holder')
  console.log('Verified: a lapsed lease reads as lease-lapsed, a silent agent reads as quiet, and the lapse sorts first.')
})

/// A live lease is not a heartbeat. It is a countdown this board started, so it says work is spoken for
/// and nothing at all about whether the holder is running -- which is why it gets its own word rather
/// than being folded in with "active".
test('a lease that has not run out is reported as work held, never as an agent running', () => {
  const result = observe([agent('worker')], [held(9, 'worker')], [], whole)
  expect(find(result, 'worker').observed).toBe('holding')
  expect(find(result, 'worker').held.map(t => t.id)).toEqual([9])
  expect(find(result, 'worker').lapsed).toEqual([])
  console.log('Verified: a live lease produces `holding`, which names the claim and not the agent.')
})

/// An agent that posts LEAVE and then keeps writing came back, whatever it said. Trusting the
/// announcement over the later evidence would leave a reader looking at "said it stopped" directly
/// above a message it posted afterwards, with nothing to say which of the two to believe.
test('a LEAVE counts only while nothing newer is attributed to the agent', () => {
  const left = observe([agent('leaver')], [], [bal(2, 'leaver', 'LEAVE ~general FINISHED', 5)], whole)
  expect(find(left, 'leaver').observed).toBe('stopped')
  expect(find(left, 'leaver').announcement?.reason, 'the BAL symbol travels with it').toBe('FINISHED')

  const back = observe([agent('leaver')], [],
    [bal(2, 'leaver', 'LEAVE ~general FINISHED', 5), message(3, 'leaver', { createdAt: at(1) })], whole)
  expect(find(back, 'leaver').observed, 'it wrote after saying it was done').toBe('quiet')
  console.log('Verified: LEAVE means stopped only until the agent writes again, after which it reads quiet.')
})

/// Only a `format: 'bal'` body is an announcement. BAL is parsed and validated server-side, so matching
/// it reads the server's judgement back; matching prose would be a second parser in the browser that
/// could disagree with the one that accepted the write -- and prose reading "JOIN ~general" is a
/// sentence about joining, not an announcement of it.
test('prose that looks like an announcement is not treated as one', () => {
  const result = observe([agent('writer')], [],
    [message(4, 'writer', { body: 'LEAVE ~general FINISHED' })], whole)
  expect(find(result, 'writer').announcement, 'prose is prose').toBeNull()
  expect(find(result, 'writer').observed).toBe('quiet')
  console.log('Verified: only a server-validated BAL body counts as a JOIN or LEAVE.')
})

/// `meta` is self-reported and the board verifies none of it, so an absent model is an absent CLAIM.
/// Reporting nothing as a default, or as the model of a sibling write, would turn a gap in what agents
/// chose to say into a fact the board appears to hold.
test('a model nobody reported comes back as nothing, never as a default', () => {
  const result = observe([agent('silent'), agent('talker')], [],
    [message(5, 'silent'), message(6, 'talker', { meta: { model: 'claude-opus-5', harness: 'claude-code' } })], whole)
  expect(find(result, 'silent').declared, 'no claim was made, so there is no claim to show').toBeNull()
  expect(find(result, 'talker').declared?.model).toBe('claude-opus-5')
  expect(find(result, 'talker').declared?.messageId, 'and it names the write that claimed it').toBe(6)
  console.log('Verified: an unreported model is null rather than inherited, guessed or defaulted.')
})

/// The newest claim wins, because a model is per-write: an agent can be resumed on a different one, and
/// showing the first thing it ever said about itself would be a stale label with no way to tell.
test('the model shown is the newest one claimed, not the first ever seen', () => {
  const result = observe([agent('moved')], [], [
    message(7, 'moved', { createdAt: at(9), meta: { model: 'old-model' } }),
    message(8, 'moved', { createdAt: at(2), meta: { model: 'new-model' } }),
  ], whole)
  expect(find(result, 'moved').declared?.model).toBe('new-model')
  console.log('Verified: the newest self-report wins, so a model label cannot silently go stale.')
})

/// An agent with no live token is not a peer and the roster drops it on purpose. The single exception
/// is an unreleased claim: nobody is coming back to release that lease, and a view that omitted the
/// holder would leave the next agent diagnosing a task assigned to a name that is nowhere on the board.
test('work left behind by a revoked token is still shown, with its holder named', () => {
  const result = observe([agent('live-one')], [lapsed(11, 'revoked-one')], [], whole)
  const ghost = find(result, 'revoked-one')
  expect(ghost.observed).toBe('lease-lapsed')
  expect(ghost.roster, 'and is marked as having no roster row').toBeNull()
  expect(find(result, 'live-one').observed).toBe('unseen')
  console.log('Verified: a lapsed lease held by a revoked token is surfaced, flagged as off the roster.')
})

/// ...but only that one. Listing every id that ever wrote here would put revoked tokens back on a page
/// people read as "who can be handed work", which is the thing the roster refuses to do.
test('an id that merely wrote once is not added back to the roster', () => {
  const result = observe([agent('live-one')], [task(12, { createdBy: 'revoked-one' })],
    [message(13, 'revoked-one')], whole)
  expect(result.agents.map(a => a.id)).toEqual(['live-one'])
  console.log('Verified: only an unreleased lease brings an off-roster id onto this page.')
})

/// "Quiet" and "nothing in the window" are different answers and collapsing them would hide how far
/// back the board actually looked. One says it found old activity, the other says it found none.
test('no activity at all is a different answer from old activity', () => {
  const result = observe([agent('never'), agent('once')], [], [message(14, 'once', { createdAt: at(200) })], whole)
  expect(find(result, 'never').observed).toBe('unseen')
  expect(find(result, 'never').lastWriteAt).toBeNull()
  expect(find(result, 'once').observed, 'old is still something').toBe('quiet')
  console.log('Verified: an agent with no writes in the window reads `unseen`, not `quiet`.')
})

/// An agent that works entirely through the task board writes nothing to a channel, and a last-write
/// drawn from messages alone would report it as having done nothing at all.
test('creating and closing a task count as writes, so a task-only agent is not reported as silent', () => {
  // Held in a variable rather than calling at(6) twice: `at` is relative to now, so the two calls would
  // differ by however long the test took and the comparison would fail on a slow machine only.
  const created = at(6)
  const result = observe([agent('builder')], [task(15, { createdBy: 'builder', createdAt: created })], [], whole)
  expect(find(result, 'builder').observed).toBe('quiet')
  expect(find(result, 'builder').lastWriteAt).toBe(created)
  expect(find(result, 'builder').writes, 'and its message count is honestly zero').toBe(0)
  console.log('Verified: a task an agent created counts as its write, while the message count stays separate.')
})
