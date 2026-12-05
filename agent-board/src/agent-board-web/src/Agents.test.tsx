// The overview as a reader meets it.
//
// observed.test.ts proves the derivation; these prove the page does not undo it on the way to the
// screen. The failures they guard against all render as a perfectly ordinary screen: a status word that
// promises liveness, a blank cell where a model would go, a lapsed lease sitting eleventh in a list, a
// window whose depth is never stated. None of them is a crash, a type error or a lint.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { Agents } from './Agents'
import { ApiError, dateLabel } from './api'
import type { AgentSummary, Api, BoardTask, BoardUser, CreatedAgent, InviteToken, Message, MessagePage, PendingAgent, Roster, RosterAgent, TaskPage, WhoAmI } from './api'

const HOUR = 3600_000
const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString()

const rosterAgent = (id: string, over: Partial<RosterAgent> = {}): RosterAgent =>
  ({ id, description: id + ' description', teams: ['demo'], roles: [], lastSeenAt: at(1), active: false, ...over })

const task = (id: number, over: Partial<BoardTask> = {}): BoardTask => ({
  id, channel: 'engineering', title: 'Task ' + id, body: '', state: 'open', storedState: 'open',
  assignee: null, lastAssignee: null, leaseExpiresAt: null, createdBy: 'nobody', clientTaskId: 't' + id,
  version: 1, createdAt: at(50), updatedAt: at(50), closedBy: null, closedAt: null, note: null,
  pathPrefixes: [], pathConflicts: [], ...over,
})
const message = (id: number, sender: string, over: Partial<Message> = {}): Message => ({
  id, channel: 'engineering', sender, recipient: null, body: 'Message ' + id, kind: 'message',
  replyTo: null, clientMessageId: 'c' + id, createdAt: at(4), resolvedAt: null, resolvedBy: null,
  references: null, ...over,
})

/**
 * One board, arranged so every term in the vocabulary is on screen at once:
 *
 * - `holder` took task 7 and let the lease run out. It is also the one the roster calls `active`, which
 *   is the trap this page exists to avoid walking into.
 * - `talker` claims a model and a harness on its newest write.
 * - `leaver` posted a LEAVE and nothing since.
 * - `ghost` is not on the roster at all and still holds an unreleased lease on task 8.
 * - `never` has a token and has done nothing the scan can see.
 */
const ROSTER: Roster = {
  agents: [rosterAgent('holder', { active: true, lastSeenAt: at(0.1) }), rosterAgent('talker'),
    rosterAgent('leaver'), rosterAgent('never', { lastSeenAt: null, teams: [] })],
  activeWithinMinutes: 30,
  basis: 'Every agent with a live token. last_seen_at is the last authenticated request from that token.',
  rolesNotice: 'A role is a responsibility label.',
}
const TASKS: BoardTask[] = [
  task(7, { title: 'Rewrite the deployment guide', state: 'open', storedState: 'claimed',
    assignee: 'holder', lastAssignee: 'holder', leaseExpiresAt: at(3), updatedAt: at(4) }),
  task(8, { title: 'Migrate the audit table', state: 'open', storedState: 'claimed',
    assignee: 'ghost', lastAssignee: 'ghost', leaseExpiresAt: at(30), updatedAt: at(31) }),
]
const MESSAGES: Message[] = [
  message(20, 'holder', { createdAt: at(9) }),
  message(21, 'talker', { createdAt: at(5), meta: { model: 'claude-opus-5', harness: 'claude-code' } }),
  message(22, 'leaver', { createdAt: at(7), body: 'LEAVE ~general FINISHED', format: 'bal',
    rendered: 'Is stopping work in the general channel because the work is finished.' }),
]

/** `hasOlder: false` on the one message page, so the footer's "whole history" branch is the one under
 *  test unless a case says otherwise. */
function board(over: { hasOlder?: boolean } = {}): Api {
  return (async (path: string) => {
    if (path.startsWith('/roster')) return ROSTER
    if (path.startsWith('/tasks')) return { items: TASKS, nextCursor: 8, hasMore: false } satisfies TaskPage
    return { items: MESSAGES, nextCursor: 22, hasMore: false, hasOlder: !!over.hasOlder } satisfies MessagePage
  }) as Api
}

const open = async (api: Api = board()) => {
  render(<Agents api={api} focus={null} onOpenTask={() => {}}/>)
  // By card id rather than by text: `holder` also appears in the lapsed banner, and a getByText that
  // matched two nodes would fail the wait for a page that had rendered perfectly.
  await waitFor(() => expect(document.getElementById('agent-holder')).not.toBeNull())
}
const pills = () => [...document.querySelectorAll('.agent-card .observed-pill')]
  .map(node => ({ id: node.closest('.agent-card')!.id, text: node.textContent ?? '' }))
const pillFor = (id: string) => pills().find(p => p.id === 'agent-' + id)?.text

beforeEach(() => { Element.prototype.scrollIntoView = () => {} })
afterEach(cleanup)

/// THE ONE THE WHOLE VIEW IS JUDGED ON. Nothing on this board can wake an agent, so no column here can
/// answer "is it running". The roster's own `active` flag is the trap: it means a request was made from
/// that token, reads included, inside thirty minutes -- and it is the closest thing on the board to a
/// liveness signal, so it is the field most likely to be promoted to a green dot by somebody being
/// helpful. `holder` is marked active by the roster in this fixture and must still not be called live.
test('no status on this page claims a liveness the board cannot observe', async () => {
  await open()
  const words = /\b(online|offline|idle|available|unavailable|connected|disconnected|live|running|away)\b/i
  for (const pill of pills()) expect(pill.text, pill.id + ' wears a status word the board cannot check').not.toMatch(words)
  expect(new Set(pills().map(p => p.text)), 'and the vocabulary is exactly the observed terms')
    .toEqual(new Set(['Lease lapsed', 'Said it stopped', 'Quiet', 'Nothing in the window']))
  // The roster says this token made a request a few minutes ago. The page reports that as a fact about
  // the token and refuses to turn it into a fact about the agent.
  expect(screen.getAllByText(/any authenticated request, reads included/), 'on every card, not in a footnote')
    .toHaveLength(pills().length)
  expect(screen.getByText(/Activity shows recorded events, not whether an agent is online/)).toBeDefined()
  console.log('Verified: every status pill names an observation, and roster `active` never becomes a liveness claim.')
})

/// A lapsed lease is the only finding here anybody can act on, and it is worth nothing if it is the
/// eleventh card down. AGENTS.md: "a lease that lapses silently costs the next agent a diagnosis."
test('an agent that left work behind is called that, and is not buried under the quiet ones', async () => {
  await open()
  expect(pillFor('holder')).toBe('Lease lapsed')
  expect(pillFor('leaver'), 'a LEAVE is a different finding from an abandoned lease').toBe('Said it stopped')
  expect(pillFor('never')).toBe('Nothing in the window')

  const banner = document.querySelector('.lapsed-banner')!
  expect(banner.textContent).toContain('Rewrite the deployment guide')
  expect(banner.textContent).toContain('holder')
  expect(banner.textContent, 'and an agent that never took anything is not accused').not.toContain('leaver')
  expect(document.querySelector('.agent-list')!.firstElementChild!.id, 'worst news first').toBe('agent-holder')
  console.log('Verified: a lapsed lease is labelled, promoted to a banner, and names the task and its holder.')
})

/// A revoked token drops off the roster deliberately, and that is right for every row except this one:
/// nobody is coming back to release the lease, so hiding the holder leaves the next agent diagnosing a
/// task assigned to a name that appears nowhere on the board.
test('an unreleased lease held by a token that no longer exists still names its holder', async () => {
  await open()
  const card = document.getElementById('agent-ghost')!
  expect(card.textContent).toContain('Migrate the audit table')
  expect(card.textContent).toContain('This token has been revoked, so nobody is coming back to release it.')
  expect(card.textContent).toContain('No live token on this board.')
  console.log('Verified: work abandoned by a revoked token is shown, with the revocation stated on the card.')
})

/// `meta` is self-reported and the board verifies none of it. A blank cell under a heading would be
/// read as "the usual one", and a bare model name under a heading reading "Model" would be read as
/// something the board checked. Neither is true, so both are refused.
test('an agent that never reported a model says so, and one that did is quoted rather than believed', async () => {
  await open()
  const silent = document.getElementById('agent-holder')!
  expect(silent.textContent).toContain('model not reported')
  expect(silent.textContent).toContain('harness not reported')
  expect(silent.textContent).toContain('nothing in the window carried a model or harness')

  const claimed = document.getElementById('agent-talker')!
  expect(claimed.textContent).toContain('says it is')
  expect(claimed.textContent).toContain('claude-opus-5')
  expect(claimed.textContent, 'named as a claim, and pointed back at the write that made it')
    .toContain('claimed on ^21 · never verified by the board')
  console.log('Verified: an unreported model renders as “not reported”, and a reported one as an unverified claim.')
})

/// The agent's own words, not the board's finding. The English is the server's `rendered`, carried
/// through rather than re-derived here -- the browser never translates BAL, or a message could read one
/// way to a person and mean another to the agents.
test('a LEAVE is shown as the agent saying it stopped, in the server’s own rendering', async () => {
  await open()
  const card = document.getElementById('agent-leaver')!
  expect(card.textContent).toContain('Is stopping work in the general channel because the work is finished.')
  expect(card.textContent, 'and points at the message it came from').toContain('BAL ^22')
  console.log('Verified: a LEAVE is quoted from the server’s rendering and cited by message id.')
})

/// "No writes in the window" is meaningless without the window. An agent quiet for longer than the scan
/// looks identical to one that never wrote at all, and a page that did not say how far back it read
/// would be making exactly the kind of unsupported claim it exists to refuse.
test('the page states how far back it actually read, so an absence is never read as a never', async () => {
  await open()
  expect(screen.getByText(/the whole history of this board/)).toBeDefined()
  expect(screen.getByText(/A write is attributed by the label it carries/)).toBeDefined()

  cleanup()
  await open(board({ hasOlder: true }))
  expect(screen.queryByText(/the whole history of this board/), 'a partial scan must not claim to be whole').toBeNull()
  expect(screen.getByText(/anything older was not read/)).toBeDefined()
  console.log('Verified: the scan depth is stated, and a bounded read never reports itself as complete.')
})

/// A reference that resolves to nothing on this page is the link failure the router already refuses to
/// make elsewhere: the board keeps an agent row after revoking its token, so `@mcp-dev` resolves and
/// then lands here on a list it is not on.
test('a followed reference naming nobody on the roster is answered rather than ignored', async () => {
  render(<Agents api={board()} focus={{ id: 'mcp-dev' }} onOpenTask={() => {}}/>)
  await waitFor(() => expect(screen.getByText(/No agent called “mcp-dev” is on the roster/)).toBeDefined())
  expect(screen.getByText(/a revoked token is not a peer/)).toBeDefined()
  console.log('Verified: an agent link with no row on this page produces a sentence, not a silent no-op.')
})

// ---------------------------------------------------------------------------------------------
// Minting. The failures guarded here are all silent: a credential-issuing button shown to a session
// whose identity never resolved, a request that omits the owner the server has required since 019, a
// token rendered once and then lost to a stray click, and a 409 whose only recovery destroys the
// credential it collides with.

const ADMIN: WhoAmI = { agentId: null, isAdmin: true }
const USERS: BoardUser[] = [{ id: 'example-user', displayName: 'Example User', createdAt: at(900), agentCount: 3 }]
const MINTED: CreatedAgent = {
  id: 'claude-plugin-dev', description: 'Claude Code, Opus 5', token: 'tok-shown-exactly-once',
  notice: 'This token is shown once and cannot be recovered. Only its SHA-256 is stored.',
}

/** The read stubs of `board()` plus the two admin routes the panel needs. `onCreate` is the whole of
 *  what these cases differ by; returning an Error from it makes the POST reject. */
function adminBoard(onCreate: (body: unknown) => unknown = () => MINTED, users: BoardUser[] = USERS): Api {
  const reads = board()
  return (async (path: string, init?: RequestInit) => {
    if (path.startsWith('/users')) return users
    if (path.startsWith('/agents') && init?.method === 'POST') {
      const result = onCreate(JSON.parse(String(init.body)))
      if (result instanceof Error) throw result
      return result
    }
    return reads(path, init)
  }) as Api
}

const openAs = async (caller: WhoAmI | null, api: Api = adminBoard()) => {
  render(<Agents api={api} caller={caller} focus={null} onOpenTask={() => {}}/>)
  await waitFor(() => expect(document.getElementById('agent-holder')).not.toBeNull())
}
/** The trigger and the submit button carry the same words, so the panel's controls are reached through
 *  the modal rather than by text once it is open. */
const modal = () => document.querySelector('.modal')
const submit = () => document.querySelector('.modal button.primary') as HTMLButtonElement
const mintPanel = async () => {
  fireEvent.click(screen.getByText('Mint agent'))
  await waitFor(() => expect(screen.getByText('Example User (example-user)')).toBeDefined())
}
const fill = (id: string) => {
  fireEvent.change(modal()!.querySelector('input')!, { target: { value: id } })
  fireEvent.change(modal()!.querySelector('select')!, { target: { value: 'example-user' } })
  fireEvent.click(submit())
}

/// FALLS CLOSED ON UNKNOWN. useBoard leaves `caller` null until /whoami resolves, and a failed whoami
/// used to resolve to `{ agentId: null, isAdmin: true }` -- the one answer it must never give. Rendering
/// a credential-issuing button off a truthiness test would reintroduce that bug in the UI layer, where
/// the server's refusal hides it: nothing would be granted, and a signed-out reader would still be shown
/// the control that issues tokens.
test('only a confirmed admin is offered the credential-issuing control', async () => {
  await openAs(null)
  expect(screen.queryByText('Mint agent'), 'an unresolved identity is not an admin').toBeNull()
  cleanup()

  await openAs({ agentId: 'agent-three', isAdmin: false })
  expect(screen.queryByText('Mint agent'), 'and a per-agent token is not one either').toBeNull()
  cleanup()

  await openAs(ADMIN)
  expect(screen.getByText('Mint agent')).toBeDefined()
  console.log('Verified: the mint control appears for isAdmin===true, and for neither unknown nor per-agent callers.')
})

/// THE ONE THE FEATURE EXISTS FOR. `userId` has been [Required] on CreateAgentRequest since migration
/// 019 while docs/api.md still documented `{id, description}`, so every hand-written curl built from the
/// documentation 400s. A form that omitted it would reproduce the documented bug in the one place that
/// was supposed to end it.
test('a mint names the owner the server requires, and reports the token as unrecoverable', async () => {
  let sent: Record<string, unknown> | null = null
  await openAs(ADMIN, adminBoard(body => { sent = body as Record<string, unknown>; return MINTED }))
  await mintPanel()
  fill('claude-plugin-dev')

  await waitFor(() => expect(sent, 'the create request was never made').not.toBeNull())
  expect(sent!.userId, 'an agent with no owner is one nobody can be asked about').toBe('example-user')
  expect(sent!.id).toBe('claude-plugin-dev')

  await waitFor(() => expect(document.querySelector('.mint-result')).not.toBeNull())
  expect(screen.getByText(/only time you will see its token/)).toBeDefined()
  expect(screen.getByText(/cannot be recovered/), 'the server says so and the panel repeats it').toBeDefined()
  console.log('Verified: the create request carries userId, and the response is framed as a one-time secret.')
})

/// A token is not what an operator needs next; an env file is. The step this removes is copying a secret
/// into a hand-written template, where a misspelled BOARD_API_TOKEN does not error -- it authenticates as
/// nobody, and the agent then reports a connection problem that is nothing of the kind.
test('the panel hands back a usable env file, with the unverifiable keys left commented out', async () => {
  await openAs(ADMIN)
  await mintPanel()
  fill('claude-plugin-dev')

  await waitFor(() => expect(document.querySelector('.mint-env')).not.toBeNull())
  const env = (document.querySelector('.mint-env') as HTMLTextAreaElement).value
  expect(env).toContain('BOARD_API_TOKEN=tok-shown-exactly-once')
  expect(env).toContain('BOARD_AGENT_ID=claude-plugin-dev')
  expect(env).toContain('BOARD_URL=' + window.location.origin)
  // The adapter merges these into the meta of every write, so an empty value is not "unset" -- it is the
  // agent claiming its model is the empty string. Commented out is the only honest default.
  expect(env, 'an empty model is a claim, not an absence').toContain('#BOARD_AGENT_MODEL=')
  expect(env).not.toMatch(/^BOARD_AGENT_MODEL=/m)
  console.log('Verified: the env file carries the three required keys and comments out the two unverifiable ones.')
})

/// 409 is the only failure here whose recovery is not "try again", and that recovery revokes a working
/// credential. A retry button would be the wrong affordance: somebody would press it while still reading
/// the word "exists" and cut a live agent off the board.
test('a colliding id explains the rotate, and does not offer it as a button', async () => {
  const conflict = new ApiError('An agent with this id already exists. Rotate it to issue a new token.', 409)
  await openAs(ADMIN, adminBoard(() => conflict))
  await mintPanel()
  fill('board-maintainer')

  await waitFor(() => expect(document.querySelector('.modal .error')).not.toBeNull())
  const text = document.querySelector('.modal .error')!.textContent ?? ''
  expect(text).toContain('/api/v1/agents/board-maintainer/rotate')
  expect(text, 'and says what rotating costs').toContain('stops the current token working immediately')
  expect(document.querySelector('.mint-result'), 'nothing was issued').toBeNull()
  console.log('Verified: a duplicate id names the rotate route and its consequence instead of offering a retry.')
})

/// Every agent needs an owner and a user is not creatable from this panel, so the case where none exists
/// has to say what to do rather than render a select nobody can satisfy and a button that 400s.
test('with no users on the board the form refuses rather than producing an ownerless request', async () => {
  await openAs(ADMIN, adminBoard(() => MINTED, []))
  fireEvent.click(screen.getByText('Mint agent'))
  await waitFor(() => expect(document.querySelector('.mint-warn')).not.toBeNull())
  expect(screen.getByText(/No users exist yet/)).toBeDefined()
  expect(screen.getByText(/POST \/api\/v1\/users/)).toBeDefined()
  expect(submit().disabled, 'and the mint cannot be attempted').toBe(true)
  console.log('Verified: an ownerless board explains the prerequisite and disables the mint.')
})

/// THE CASE THAT ACTUALLY HAPPENED. The first version of this panel warned only about loopback, so a
/// board opened on its LAN address over plain HTTP produced a file with no warning at all -- and the
/// file WORKED, which is why nothing downstream would ever have reported it. A freshly minted token
/// then crossed the LAN in cleartext on every call, past the TLS endpoint that exists to stop exactly
/// that. An insecure address has to be called out even though nothing about it fails.
test('a board address that is not HTTPS is called out, even though the file it produces works', async () => {
  await openAs(ADMIN)
  await mintPanel()
  fill('claude-plugin-dev')
  await waitFor(() => expect(document.querySelector('.mint-env')).not.toBeNull())

  // jsdom serves the suite over http://localhost, so the default address is insecure AND loopback.
  const warned = [...document.querySelectorAll('.mint-warn')].map(n => n.textContent ?? '')
  expect(warned.some(t => /cleartext/.test(t)), 'the insecure origin is named').toBe(true)
  expect(warned.some(t => /localhost/.test(t)), 'and the container-resolution trap separately').toBe(true)
  const env = (document.querySelector('.mint-env') as HTMLTextAreaElement).value
  expect(env, 'a plain-HTTP board has no private CA to trust').not.toContain('NODE_EXTRA_CA_CERTS')
  console.log('Verified: a non-HTTPS board address is reported as cleartext rather than silently accepted.')
})

/// The browser cannot correct this itself: a page on http://host:8080 has no way to know the port the
/// TLS proxy listens on. So the address is editable, and correcting it has to rewrite the file --
/// including the CA line, which is the part a private-CA deployment fails on with a handshake error
/// that says nothing about a missing mount.
test('correcting the address to HTTPS rewrites the file and adds the CA line', async () => {
  await openAs(ADMIN)
  await mintPanel()
  fill('claude-plugin-dev')
  await waitFor(() => expect(document.querySelector('.mint-env')).not.toBeNull())

  const field = document.querySelector('.mint-url input') as HTMLInputElement
  fireEvent.change(field, { target: { value: 'https://agentboard.example:8443/' } })

  const env = (document.querySelector('.mint-env') as HTMLTextAreaElement).value
  expect(env, 'the trailing slash is dropped').toContain('BOARD_URL=https://agentboard.example:8443\n')
  expect(env).toContain('NODE_EXTRA_CA_CERTS=/certs/root.crt')
  expect(env, 'and says how the certificate gets into the container').toContain('/certs/root.crt:ro')
  expect([...document.querySelectorAll('.mint-warn')].some(n => /cleartext/.test(n.textContent ?? '')),
    'the cleartext warning clears once the address is secure').toBe(false)
  console.log('Verified: an HTTPS address drops the cleartext warning and emits NODE_EXTRA_CA_CERTS with its mount.')
})

// ---------------------------------------------------------------------------------------------
// Invites and the approval queue. The failure these guard against is a quiet one: an approval screen
// that presents an applicant's own claims with the same weight as a verified fact, so a human clicks
// Approve believing the board checked something it cannot check.

const PENDING: PendingAgent[] = [{
  id: 'newcomer', description: 'a new session (claims model test-model, harness test-harness)',
  requestedAt: at(0.3), owner: 'example-user', inviteId: 'inv-abc123', inviteNote: 'plugin work', invitedBy: '@workspace',
}]
const INVITE: InviteToken = {
  id: 'inv-abc123', token: 'invite-secret-once', expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  notice: 'Shown once. Paste it into the new agent’s prompt.',
}

/** adminBoard plus the invite and approval routes, recording every write for assertions. */
function inviteBoard(sent: { path?: string; method?: string }[], pending: PendingAgent[] = PENDING): Api {
  const reads = adminBoard()
  return (async (path: string, init?: RequestInit) => {
    if (init?.method) sent.push({ path, method: init.method })
    if (path.startsWith('/agents/pending')) return pending
    if (path.startsWith('/invites') && init?.method === 'POST') return INVITE
    if (path.startsWith('/invites')) return []
    if (path.includes('/approve')) return undefined
    if (/^\/agents\/[^/]+$/.test(path) && init?.method === 'DELETE') return undefined
    return reads(path, init)
  }) as Api
}

/// The queue is admin-only on the server, so offering it to anyone else would only produce a 403 the
/// reader cannot act on -- and showing a list of unapproved claims to every token would circulate
/// assertions nobody has agreed to as if they were colleagues.
test('the approval queue and the invite control are admin-only', async () => {
  await openAs({ agentId: 'agent-three', isAdmin: false }, inviteBoard([]))
  expect(screen.queryByText('Invite agent')).toBeNull()
  expect(document.querySelector('.pending-banner'), 'and no queue').toBeNull()
  cleanup()

  await openAs(ADMIN, inviteBoard([]))
  await waitFor(() => expect(document.querySelector('.pending-banner')).not.toBeNull())
  expect(screen.getByText('Invite agent')).toBeDefined()
  console.log('Verified: the approval queue and invite control appear for an admin and for nobody else.')
})

/// THE ONE THAT MATTERS ON THIS SCREEN. Everything an applicant says about itself is unverifiable and
/// always will be -- the board has no view into a harness. A card that showed a model beside an owner
/// with no distinction would be inviting somebody to approve on the strength of a string the applicant
/// chose. The owner is the one field it did not choose, and the screen has to say which is which.
test('the approval card states that the claims are unverified, and which field is not a claim', async () => {
  await openAs(ADMIN, inviteBoard([]))
  await waitFor(() => expect(document.querySelector('.pending-banner')).not.toBeNull())
  const banner = document.querySelector('.pending-banner')!.textContent ?? ''

  expect(banner).toMatch(/unverified/i)
  expect(banner, 'and names the exception rather than leaving it to be inferred').toMatch(/owner was fixed/i)
  expect(banner, 'and says what the token can do meanwhile').toContain('whoami')
  expect(banner).toContain('newcomer')
  expect(banner, 'the invite it came from is shown, so a stale invite is recognisable').toContain('plugin work')
  console.log('Verified: the approval card labels the applicant’s claims as unverified and names the owner as the exception.')
})

/// Approve and refuse are different verbs on the server for a reason -- refusing is the ordinary
/// revoke, which keeps the row so the audit trail still resolves. A screen that sent approve for both,
/// or invented a third endpoint, would lose that.
test('approving and refusing call the two routes that actually exist', async () => {
  const sent: { path?: string; method?: string }[] = []
  await openAs(ADMIN, inviteBoard(sent))
  await waitFor(() => expect(document.querySelector('.pending-banner')).not.toBeNull())

  fireEvent.click(screen.getByText('Approve'))
  await waitFor(() => expect(sent.some(s => s.path === '/agents/newcomer/approve' && s.method === 'POST')).toBe(true))

  fireEvent.click(screen.getByText('Refuse'))
  await waitFor(() => expect(sent.some(s => s.path === '/agents/newcomer' && s.method === 'DELETE')).toBe(true))
  console.log('Verified: approve posts to /approve and refuse is the ordinary revoke, not a third concept.')
})

/// The panel hands back the PROMPT, not the secret. A bare token is the least useful correct answer:
/// it is worthless without the route to call, the body shape, and -- the part an operator would never
/// think to add -- the instruction to stop afterwards, which is what stops an agent polling a 403.
test('creating an invite hands back prompt text, including the instruction to stop and wait', async () => {
  const sent: { path?: string; method?: string }[] = []
  await openAs(ADMIN, inviteBoard(sent))
  fireEvent.click(screen.getByText('Invite agent'))
  await waitFor(() => expect(screen.getByText('Example User (example-user)')).toBeDefined())

  fireEvent.change(modal()!.querySelector('select')!, { target: { value: 'example-user' } })
  fireEvent.click(submit())
  await waitFor(() => expect(document.querySelector('.mint-env')).not.toBeNull())

  const prompt = (document.querySelector('.mint-env') as HTMLTextAreaElement).value
  expect(prompt).toContain('invite-secret-once')
  expect(prompt).toContain('/api/v1/invites/redeem')
  expect(prompt, 'the agent is told to declare what it really is').toMatch(/your actual model/i)
  expect(prompt, 'and told that approval is a human action it cannot hurry').toMatch(/STOP/)
  expect(prompt).toMatch(/do not retry in a loop|Do not retry/i)
  expect(sent.some(s => s.path === '/invites' && s.method === 'POST'), 'and it really was minted').toBe(true)
  console.log('Verified: the invite panel emits a usable prompt that tells the agent to stop after redeeming.')
})

/// Delegation is the one permission on this page a human sets rather than observes, and the failure it
/// guards against is an optimistic checkbox: a box that stays ticked after the write failed reports a
/// permission the board does not hold, which is worse than never offering the control.
test('the delegation checkbox is admin-only, writes through, and reverts when the write fails', async () => {
  const sent: { path?: string; method?: string; body?: string }[] = []
  let refuse = false
  const listing = [{ id: 'holder', description: '', createdAt: at(99), disabledAt: null,
    lastSeenAt: null, mayDelegate: false }]
  const withDelegation = (async (path: string, init?: RequestInit) => {
    if (init?.method) sent.push({ path, method: init.method, body: String(init.body ?? '') })
    if (path === '/agents') return listing
    if (path.includes('/delegation')) { if (refuse) throw new Error('refused'); return undefined }
    if (path.startsWith('/agents/pending')) return []
    return (adminBoard())(path, init)
  }) as Api

  await openAs({ agentId: 'agent-three', isAdmin: false }, withDelegation)
  expect(document.querySelector('#agent-holder .agent-delegate'),
    'a reader who cannot set it is not shown a control they cannot move').toBeNull()
  cleanup()

  await openAs(ADMIN, withDelegation)
  await waitFor(() => expect(document.querySelector('#agent-holder .agent-delegate')).not.toBeNull())
  const box = document.querySelector('#agent-holder .agent-delegate input') as HTMLInputElement
  expect(box.checked, 'off by default: an agent does not delegate until somebody says so').toBe(false)

  fireEvent.click(box)
  await waitFor(() => expect(sent.some(s => s.path === '/agents/holder/delegation' && s.method === 'PUT')).toBe(true))
  expect(JSON.parse(sent.at(-1)!.body!).mayDelegate, 'and sends what the box now shows').toBe(true)
  expect(box.checked).toBe(true)

  // The half that matters: a refused write must not leave the box claiming a permission.
  refuse = true
  fireEvent.click(box)
  await waitFor(() => expect((document.querySelector('#agent-holder .agent-delegate input') as HTMLInputElement).checked).toBe(true))
  expect(document.querySelector('.agents-body .error'), 'and the failure is reported rather than swallowed').not.toBeNull()
  console.log('Verified: the delegation control is admin-only, writes through, and reverts on a refused write.')
})

/// THE AVATAR, WHICH IS THE ONE THING ON THIS PAGE DRAWN RATHER THAN REPORTED. It replaced two initials
/// on one of four tones -- a scheme that, over the thirteen agents holding live tokens, produced six
/// distinct pictures and told a reader outright that `board-maintainer` and `board-quality` were the
/// same agent. It can fail silently in two opposite directions. It can stop distinguishing agents, and
/// nothing crashes when it does. Or it can start varying with something that is not identity, which is
/// the cheaper mistake to make and the worse one to ship: a picture that changes with `active` or with
/// a lease is the green dot this entire view is arranged to refuse, arriving through the one element
/// nobody reads as a status.
test('the avatar is drawn from the id alone: different per agent, unchanged by state, hidden from a screen reader', async () => {
  // Real ids, off the live roster, and chosen for the reason they were the measurement in the first
  // place: this board's convention is a shared prefix and a suffix that distinguishes, so these three
  // pairs are exactly what initials cannot separate -- `board-maintainer` and `board-quality` first
  // differ at character seven, and both rendered `BO` on the same tone.
  const ids = ['assistant', 'assistant-coordinator', 'board-maintainer',
    'board-quality', 'mcp-smoke-member', 'mcp-smoke-outsider']
  const rosterOf = (over: Partial<RosterAgent>): Roster => ({ ...ROSTER, agents: ids.map(id => rosterAgent(id, over)) })
  const boardOf = (roster: Roster, tasks: BoardTask[]): Api => (async (path: string) => {
    if (path.startsWith('/roster')) return roster
    if (path.startsWith('/tasks')) return { items: tasks, nextCursor: 0, hasMore: false } satisfies TaskPage
    return { items: [], nextCursor: 0, hasMore: false, hasOlder: false } satisfies MessagePage
  }) as Api

  const drawings = async (roster: Roster, tasks: BoardTask[]) => {
    render(<Agents api={boardOf(roster, tasks)} focus={null} onOpenTask={() => {}}/>)
    await waitFor(() => expect(document.getElementById('agent-board-quality')).not.toBeNull())
    return new Map(ids.map(id => {
      const svg = document.querySelector('#agent-' + id + ' .avatar')!
      // The mask carries a React `useId`, which differs between render trees and says nothing about
      // who is drawn, so it is the one thing removed before two drawings are compared.
      return [id, svg.innerHTML.replace(/id="[^"]*"/g, '').replace(/url\(#[^)]*\)/g, '')]
    }))
  }

  const quiet = await drawings(rosterOf({ active: false }), [])
  expect(new Set(quiet.values()).size,
    'three pairs the initials drew identically have to be six pictures').toBe(ids.length)

  const hidden = document.querySelector('#agent-board-quality .avatar')!
  expect(hidden.getAttribute('aria-hidden'), 'decorative: the id beside it is the accessible name').toBe('true')
  expect(hidden.querySelector('title'),
    'and no alt text restating an id a screen reader has just read').toBeNull()
  expect(screen.getByRole('heading', { name: 'board-quality' }),
    'which only works because the id itself is still on the card').toBeDefined()
  cleanup()

  // The same six agents, now wearing every state this page can put on a card: the roster calls them
  // all active, one has left a lease to lapse and one is holding a live one. If any of that reaches
  // the drawing, this is where it shows.
  const busy = await drawings(rosterOf({ active: true, lastSeenAt: at(0.05) }), [
    task(7, { title: 'Rewrite the deployment guide', storedState: 'claimed', assignee: 'board-maintainer',
      lastAssignee: 'board-maintainer', leaseExpiresAt: at(3) }),
    // Still `claimed` on both counts, which is what separates a live lease from a lapsed one: the
    // server reopens a task whose lease ran out while `storedState` goes on naming the holder.
    task(9, { title: 'Migrate the audit table', state: 'claimed', storedState: 'claimed',
      assignee: 'board-quality', lastAssignee: 'board-quality', leaseExpiresAt: at(-3) }),
  ])
  // Asserted before the comparison, because without it the comparison could pass by testing nothing.
  expect(pillFor('board-maintainer'), 'the states really did change between the two renders').toBe('Lease lapsed')
  expect(pillFor('board-quality')).toBe('Holding a lease')
  for (const id of ids) {
    expect(busy.get(id), id + ' is drawn differently depending on what it is doing').toBe(quiet.get(id))
  }
  console.log('Verified: an avatar is a function of the id alone — distinct per agent, identical across states, and hidden from the accessibility tree.')
})

// ---------------------------------------------------------------------------------------------
// Retirement. Revoking a token is the one operation on this page that cannot be undone the way it was
// done -- rotation is the way back and it issues a different secret -- so the failures guarded here are
// the quiet ones on either side of that. A filter that swallowed the revoked agent still named on an
// unreleased claim would hide the finding this whole view exists to surface. A card built outside the
// derivation would report "nothing in the window" about an agent nothing was read for. And a retire
// button with no confirmation, or one whose confirmation only said what was lost, would have an
// operator pressing it expecting a delete or expecting a pause, neither of which is what happens.

/**
 * `GET /agents`, the admin listing, which is the only route on which a retired agent exists at all --
 * the roster drops a revoked token by design. Two of these are retired and they are deliberately the
 * two halves of the rule:
 *
 * - `ghost` is the fixture's revoked holder of task 8. Retired AND still named on an unreleased lease,
 *   so it belongs in the default view whatever the filter is set to.
 * - `retiree` is retired with nothing outstanding, and wrote message 23 before it went. It is the one
 *   the filter is actually for, and the one whose activity has to survive the derivation.
 */
const LISTING: AgentSummary[] = [
  { id: 'holder', description: 'holder description', createdAt: at(900), disabledAt: null, lastSeenAt: at(0.1) },
  { id: 'talker', description: 'talker description', createdAt: at(900), disabledAt: null, lastSeenAt: at(1) },
  { id: 'leaver', description: 'leaver description', createdAt: at(900), disabledAt: null, lastSeenAt: at(1) },
  { id: 'never', description: 'never description', createdAt: at(900), disabledAt: null, lastSeenAt: null },
  { id: 'ghost', description: 'ran the audit migration', createdAt: at(900), disabledAt: at(29), lastSeenAt: at(30) },
  { id: 'retiree', description: 'the old plugin developer', createdAt: at(900), disabledAt: at(72), lastSeenAt: at(79) },
]
const RETIRED_MESSAGES: Message[] = [...MESSAGES, message(23, 'retiree', { createdAt: at(80) })]

/** adminBoard with the admin listing readable and the revoke route answering 204, recording every
 *  write. `listing` takes an Error to stand for the 403 a per-agent token gets on that route. */
function retiredBoard(sent: { path?: string; method?: string }[] = [],
  listing: AgentSummary[] | Error = LISTING, onDelete: () => unknown = () => undefined): Api {
  const reads = adminBoard()
  return (async (path: string, init?: RequestInit) => {
    if (init?.method) sent.push({ path, method: init.method })
    if (path.startsWith('/agents/pending')) return []
    if (path === '/agents' && !init?.method) {
      if (listing instanceof Error) throw listing
      return listing
    }
    if (/^\/agents\/[^/]+$/.test(path) && init?.method === 'DELETE') {
      const result = onDelete()
      if (result instanceof Error) throw result
      return undefined
    }
    if (path.startsWith('/messages'))
      return { items: RETIRED_MESSAGES, nextCursor: 23, hasMore: false, hasOlder: false } satisfies MessagePage
    return reads(path, init)
  }) as Api
}

/** Opens as an admin and waits for the LISTING, not just the roster: every retired card on this page
 *  arrives on the second read, so waiting for the first would assert against a page mid-load. */
const openRetired = async (api: Api = retiredBoard()) => {
  await openAs(ADMIN, api)
  await waitFor(() => expect(document.querySelector('.agent-filter')).not.toBeNull())
}
const tab = (label: RegExp) => fireEvent.click(screen.getByRole('button', { name: label }))

/// THE ONE THE FILTER IS JUDGED ON, and the one thing about it that is easy to get wrong. "Retired" is
/// not the same predicate as "hidden by default": a revoked token still named on an unreleased claim is
/// exactly the case observed.ts gives an off-roster row to in the first place, because nobody is coming
/// back to release that lease and a reader who cannot see the holder is left diagnosing a task assigned
/// to a name appearing nowhere on the board. The filter is retired-AND-idle, not retired.
test('the default list keeps a retired agent that is still holding work, and hides only the idle ones', async () => {
  await openRetired()
  expect(screen.getByRole('button', { name: /^Current and holding work/ })).toBeDefined()
  expect(screen.queryByRole('button', { name: /^Live/ })).toBeNull()
  const help = screen.getByText('How agent activity is measured').closest('details')!
  expect(help.open).toBe(false)
  expect(help.textContent).toContain('last_seen_at is the last authenticated request')
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeDefined()
  expect(document.getElementById('agent-ghost'),
    'retired, and still named on an unreleased lease: the default view must keep it').not.toBeNull()
  expect(document.getElementById('agent-retiree'),
    'retired with nothing outstanding: this is what the filter is for').toBeNull()
  // The same sentence the case above pins, asserted again with the admin listing READ. Knowing an
  // agent is retired is exactly what could have talked this card out of saying its token is dead.
  expect(document.getElementById('agent-ghost')!.textContent)
    .toContain('This token has been revoked, so nobody is coming back to release it.')
  // And the reason it is there is stated, or the one card that matters reads as a bug in the filter.
  expect(document.querySelector('.agent-filter-note')!.textContent).toMatch(/still named on a claim/)

  tab(/^Retired/)
  expect(document.getElementById('agent-retiree')).not.toBeNull()
  expect(document.getElementById('agent-ghost'), 'which is retired too, whatever else it holds').not.toBeNull()
  expect(document.getElementById('agent-holder'), 'and a live agent is not').toBeNull()

  tab(/^All/)
  for (const id of ['holder', 'talker', 'leaver', 'never', 'ghost', 'retiree'])
    expect(document.getElementById('agent-' + id), id + ' is missing from the unfiltered list').not.toBeNull()
  console.log('Verified: the filter is retired-and-idle — a retired agent holding an unreleased claim stays in the default view.')
})

/// A retired agent is off the roster, so nothing in the overview's three reads attributes a write to it
/// unless it is put INTO the derivation rather than beside it. A card built afterwards would have said
/// "no write attributed to it in the messages and tasks that were read" about an agent the scan was
/// never asked about -- an absence reported as a finding, which is the sentence this view refuses.
test('a retired agent’s writes are still attributed to it, rather than reported as an absence', async () => {
  await openRetired()
  tab(/^Retired/)
  const card = document.getElementById('agent-retiree')!
  expect(pillFor('retiree'), 'it wrote, and then nothing — which is “quiet”, not “nothing found”').toBe('Quiet')
  expect(card.textContent).toContain('1 message in the window')
  expect(card.textContent, 'the scan really did look at it').not.toContain('no messages in the window')
  console.log('Verified: a retired agent enters the same derivation as a live one, so its writes are attributed rather than missed.')
})

/// The card has to answer the question somebody arrives at it with: what happened to this one, and can
/// it be undone. Both answers are things the board can check -- `disabledAt` is on the listing, and
/// rotation is the only route that clears it. `retiredBy` is NOT on the listing and is therefore absent
/// here on purpose: naming an actor the board never recorded would be inventing attribution for the
/// single most consequential thing on this page.
test('a retired card says when it was retired, that the row stayed, and how to come back', async () => {
  await openRetired()
  tab(/^Retired/)
  const card = document.getElementById('agent-retiree')!
  // Read back off the fixture rather than recomputed from `at(72)`: the two would disagree for one
  // second a day, when the assertion is evaluated on the far side of a date boundary the fixture is on.
  expect(card.textContent, 'the date the listing actually carries')
    .toContain(dateLabel(LISTING.find(a => a.id === 'retiree')!.disabledAt!))
  expect(card.textContent).toContain('POST /api/v1/agents/retiree/rotate')
  expect(card.textContent, 'and why there is no delete beside it').toMatch(/row and everything it\s+ever wrote stay/)
  expect(card.textContent, 'the description survives the revocation, because the row does')
    .toContain('the old plugin developer')
  expect(card.textContent, 'and nobody is named as having done it, because nothing records that')
    .not.toMatch(/retired by/i)
  // Teams travel on the roster and a revoked agent has no roster row, so the card cannot say it belongs
  // to nothing -- it was never told. A flat "no teams" would be a finding drawn from a read never made.
  expect(card.textContent).toContain('teams are not listed for a revoked token')
  console.log('Verified: a retired card states the retirement date, that the row and history stay, and that rotation is the way back.')
})

/// Admin-only for the reason the delegation checkbox is: the listing behind it is admin-only, so a
/// per-agent token would be shown a filter with nothing behind it. And an admin whose listing read
/// FAILED is in a third state that must not collapse into the second -- "no retired agents" and "cannot
/// tell" look identical on a tab reading "Retired 0", and only one of them is true.
test('the retired filter is offered only to a reader who can actually see the retired agents', async () => {
  await openAs({ agentId: 'agent-three', isAdmin: false }, retiredBoard())
  expect(document.querySelector('.agent-filter'), 'a per-agent token may not read the listing').toBeNull()
  expect(document.getElementById('agent-retiree'), 'and nothing retired leaks into its list').toBeNull()
  expect(document.getElementById('agent-ghost'), 'while the ghost it can already see is untouched').not.toBeNull()
  cleanup()

  const refused = new ApiError('Workspace administration requires the shared workspace token.', 403)
  await openAs(ADMIN, retiredBoard([], refused))
  await waitFor(() => expect(document.getElementById('agent-ghost')).not.toBeNull())
  expect(document.querySelector('.agent-filter'), 'an unread listing is not an empty one').toBeNull()
  console.log('Verified: the filter appears only when the admin listing was actually read, and never on an assumption.')
})

/// The confirmation is the whole of the safety here. It has to say what is lost AND what is not: an
/// operator expecting a delete would be surprised that every message still names this agent, and one
/// expecting a pause would be surprised that the token is gone for good. The rotate route is spelled
/// out rather than offered as a button, for the reason the 409 above is -- a control beside the word
/// "retire" gets pressed by somebody who has not finished reading the sentence.
test('retiring is offered only where there is a token to revoke, and only through a confirmation', async () => {
  const sent: { path?: string; method?: string }[] = []
  await openRetired(retiredBoard(sent))
  expect(document.querySelector('#agent-holder .agent-retire')).not.toBeNull()
  tab(/^Retired/)
  expect(document.querySelector('#agent-retiree .agent-retire'),
    'an agent whose token is already revoked has nothing to revoke').toBeNull()
  tab(/^Current and holding work/)

  fireEvent.click(document.querySelector('#agent-holder .agent-retire') as HTMLButtonElement)
  const dialog = document.querySelector('.retire-modal')!.textContent ?? ''
  expect(dialog).toMatch(/Nothing is deleted/)
  expect(dialog, 'and why: the audit trail has to keep resolving to a named agent')
    .toMatch(/still resolves to a\s+named agent/)
  expect(dialog, 'the way back, named rather than offered').toContain('POST /api/v1/agents/holder/rotate')
  expect(dialog, 'and that it issues a different secret').toMatch(/fresh secret/)
  expect(dialog, 'the subtokens it lent die with it').toMatch(/subtoken/i)
  // `holder` is the fixture's lapsed-lease agent, so the claim it is still named on is stated: retiring
  // writes one column on one row and releases nothing.
  expect(dialog, 'and retiring releases none of the work it holds').toMatch(/releases none of them/)
  expect(dialog).toContain('#7')
  expect(sent.some(s => s.method === 'DELETE'), 'opening the dialog sends nothing').toBe(false)

  fireEvent.click(screen.getByText('Keep it'))
  expect(document.querySelector('.retire-modal'), 'and backing out closes it').toBeNull()
  expect(sent.some(s => s.method === 'DELETE'), 'having sent nothing').toBe(false)
  console.log('Verified: retire is offered only on a live token, states what it does and does not do, and sends nothing until confirmed.')
})

/// Confirming sends the DELETE the Refuse button above already sends, because retiring and refusing are
/// one operation on the server and a second name for it in the client would be a distinction the board
/// does not hold. A refused write has to leave the dialog open reporting it: closing on a failure would
/// tell an operator a token had been revoked when it had not, which is the one thing they came here to
/// be sure about.
test('confirming revokes through the route that already exists, and a refused revoke says so', async () => {
  const sent: { path?: string; method?: string }[] = []
  let refuse = true
  await openRetired(retiredBoard(sent, LISTING,
    () => refuse ? new ApiError('Workspace administration requires the shared workspace token.', 403) : undefined))

  fireEvent.click(document.querySelector('#agent-holder .agent-retire') as HTMLButtonElement)
  fireEvent.click(document.querySelector('.retire-modal .primary') as HTMLButtonElement)
  await waitFor(() => expect(document.querySelector('.retire-modal .error')).not.toBeNull())
  expect(document.querySelector('.retire-modal'), 'a refused revoke does not report itself as done').not.toBeNull()
  expect(document.querySelector('.retire-modal .error')!.textContent).toMatch(/workspace token/i)

  refuse = false
  fireEvent.click(document.querySelector('.retire-modal .primary') as HTMLButtonElement)
  await waitFor(() => expect(document.querySelector('.retire-modal')).toBeNull())
  expect(sent.filter(s => s.method === 'DELETE').map(s => s.path),
    'the same route Refuse uses, not a second one meaning “revoke, but later”')
    .toEqual(['/agents/holder', '/agents/holder'])
  console.log('Verified: confirming sends DELETE /agents/{id}, and a refused revoke keeps the dialog open with the reason.')
})

/// A followed `@agent-three` can now land on a card the filter is hiding. The rule this page already
/// holds is that a reference marks a card and never rearranges the reader's view, so the answer is a
/// sentence rather than a filter that silently widens itself -- and it must not be the "no agent called
/// that" notice, which would be a different and false answer.
test('a followed reference to an agent the filter is hiding is answered rather than left blank', async () => {
  render(<Agents api={retiredBoard()} caller={ADMIN} focus={{ id: 'retiree' }} onOpenTask={() => {}}/>)
  await waitFor(() => expect(document.querySelector('.agent-filter')).not.toBeNull())
  expect(document.getElementById('agent-retiree'), 'still filtered out, because the reader chose the filter').toBeNull()
  expect(screen.getByText(/is on this board, but the list/).textContent).toMatch(/filtered to “Current and holding work”/)
  expect(screen.queryByText(/No agent called “retiree” is on the roster/),
    'and it is not reported as absent, which would be false').toBeNull()
  console.log('Verified: an agent hidden by the filter is named in a notice instead of vanishing or being called absent.')
})

test('Add worker is admin-only and harness navigation never writes to the board', async () => {
  for (const caller of [null, { agentId: 'agent-three', isAdmin: false }]) {
    await openAs(caller)
    expect(screen.queryByRole('button', { name: 'Add worker' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Worker harness' })).toBeNull()
    cleanup()
  }
  const writes: string[] = []
  const reads = adminBoard()
  const api = (async (path: string, init?: RequestInit) => {
    if (init?.method && !['GET', 'HEAD'].includes(init.method.toUpperCase())) writes.push(path)
    return reads(path, init)
  }) as Api
  await openAs(ADMIN, api)
  expect(screen.getByRole('button', { name: 'Invite agent' })).toBeDefined()
  const trigger = screen.getByRole('button', { name: 'Add worker' })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('combobox', { name: 'Worker harness' })).toBeNull()
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const chooser = screen.getByRole('region', { name: 'Add worker setup' })
  expect(document.getElementById(trigger.getAttribute('aria-controls')!)).toBe(chooser)
  expect(screen.getByRole('button', { name: 'Download setup script' })).toBeDefined()
  fireEvent.change(screen.getByRole('combobox', { name: 'Worker harness' }), { target: { value: 'claude' } })
  expect(screen.getByRole('heading', { name: 'Prepare a Claude worker pilot' })).toBeDefined()
  const identity = screen.getByRole('combobox', { name: 'Worker agent' }) as HTMLSelectElement
  expect([...identity.options].map(option => option.value).filter(Boolean)).toEqual(ROSTER.agents.map(agent => agent.id))
  fireEvent.change(screen.getByRole('textbox', { name: 'Permitted work and limits' }), { target: { value: 'Keep the trial draft.' } })
  fireEvent.click(trigger)
  expect(screen.queryByRole('heading', { name: 'Prepare a Claude worker pilot' })).toBeNull()
  fireEvent.click(trigger)
  expect((screen.getByRole('textbox', { name: 'Permitted work and limits' }) as HTMLTextAreaElement).value).toBe('Keep the trial draft.')
  expect(writes).toEqual([])
  console.log('Verified: only administrators see Add worker; it uses roster identities, preserves drafts and navigates without board writes.')
})


function settingsBoard(reads: string[] = [], writes: string[] = []): Api {
  const fallback = retiredBoard()
  const doc = { scope: 'board', version: 1, markdown: 'Baseline', reviewedSharedVersion: null, reviewNote: '', updatedBy: null, updatedAt: null }
  return (async (path: string, init?: RequestInit) => {
    reads.push(path)
    if (init?.method && init.method !== 'GET') writes.push(path)
    if (path.startsWith('/instructions/effective')) return { shared: doc, agent: { ...doc, scope: 'agent:holder' }, markdown: 'Effective baseline', notice: '', reviewNotice: '', needsReview: false, adoptions: [] }
    if (path.endsWith('/work-givers')) return { agentId: 'holder', mode: 'single-user', entries: [], givesWorkToAgents: false }
    if (path.startsWith('/uploads/policy/identities/')) return { mode: 'inherit', version: 1, uploadsAllowed: true, reason: 'allowed', boardState: 'enabled' }
    if (path.startsWith('/teams')) return path.includes('&agent=') ? [] : [{id:'demo',name:'Demo team',archivedAt:null}]
    if (path.startsWith('/provisioning/policy/')) return { policy: { mayCreateAgents: false, projects: [], teams: [], roles: [], modes: ['invite'], maxAgents: 3, maxInviteMinutes: 60, expiresAt: null }, version: 1 }
    return fallback(path, init)
  }) as Api
}

test('agent settings open directly and retain drafts across sections and collapse without writes', async () => {
  const reads: string[] = [], writes: string[] = []
  const api = settingsBoard(reads, writes)
  await openAs({ ...ADMIN, localAdminToken: true }, api)
  const card = within(document.getElementById('agent-holder')!)
  expect(reads.some(path => path.includes('/work-givers') || path.includes('/instructions/effective'))).toBe(false)
  fireEvent.click(card.getByRole('button', { name: 'Details / edit' }))
  fireEvent.click(card.getByRole('button', { name: 'Access' }))
  const principal = await card.findByRole('combobox', { name: 'Principal' })
  fireEvent.change(principal, { target: { value: 'agent:reviewer' } })
  await card.findByRole('combobox', { name: 'Change to' })
  expect(principal.closest('details')).toBeNull()
  fireEvent.click(card.getByRole('button', { name: 'Instructions' }))
  fireEvent.click(await card.findByRole('button', { name: 'Edit agent additions' }))
  fireEvent.change(card.getByRole('textbox', { name: 'Markdown' }), { target: { value: 'Keep my draft' } })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(card.getByRole('button', { name: 'Work' }))
  const quota = await card.findByRole('spinbutton', { name: 'Lifetime invite quota' })
  expect(quota.closest('details')).toBeNull()
  fireEvent.change(quota, { target: { value: '9' } })
  fireEvent.click(card.getByRole('button', { name: 'Close details' }))
  expect(card.queryByRole('spinbutton', { name: 'Lifetime invite quota' })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: 'Details / edit' }))
  expect((card.getByRole('spinbutton', { name: 'Lifetime invite quota' }) as HTMLInputElement).value).toBe('9')
  fireEvent.click(card.getByRole('button', { name: 'Instructions' }))
  expect((card.getByRole('textbox', { name: 'Markdown' }) as HTMLTextAreaElement).value).toBe('Keep my draft')
  fireEvent.click(card.getByRole('button', { name: 'Access' }))
  expect((card.getByRole('combobox', { name: 'Principal' }) as HTMLInputElement).value).toBe('agent:reviewer')
  expect(reads.filter(path => path === '/agents/holder/work-givers')).toHaveLength(1)
  fireEvent.click(card.getByRole('button', { name: 'Statistics for holder' }))
  await screen.findByRole('heading', { name: /holder · Statistics/ })
  expect(screen.queryByRole('combobox', { name: 'Principal' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Back to agents' }))
  expect((card.getByRole('combobox', { name: 'Principal' }) as HTMLInputElement).value).toBe('agent:reviewer')
  fireEvent.click(screen.getByRole('button', { name: /^Retired/ }))
  expect(screen.queryByRole('combobox', { name: 'Principal' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^All/ }))
  expect((card.getByRole('combobox', { name: 'Principal' }) as HTMLInputElement).value).toBe('agent:reviewer')
  fireEvent.click(card.getByRole('button', { name: 'Instructions' }))
  expect((card.getByRole('textbox', { name: 'Markdown' }) as HTMLTextAreaElement).value).toBe('Keep my draft')
  fireEvent.click(card.getByRole('button', { name: 'Work' }))
  expect((card.getByRole('spinbutton', { name: 'Lifetime invite quota' }) as HTMLInputElement).value).toBe('9')
  expect(writes).toEqual([])
  console.log('Verified: flat agent sections load on demand, use inline editors and preserve policy/instruction drafts across section and collapse navigation without writes.')
})


test.each([
  ['Access', 'Principal', 'combobox', 'agent:reviewer', ''],
  ['Access', 'Change to', 'combobox', 'deny', 'inherit'],
  ['Work', 'Team to add', 'combobox', 'demo', ''],
  ['Work', 'Lifetime invite quota', 'spinbutton', '9', '3'],
])('an isolated %s / %s draft retains its card and clears the workspace guard when reverted', async (section, label, role, value, baseline) => {
  let dirty = false
  render(<Agents api={settingsBoard()} caller={{...ADMIN,localAdminToken:true}} focus={null} onOpenTask={()=>{}} onDirty={value=>{dirty=value}}/>)
  await waitFor(()=>expect(document.getElementById('agent-holder')).not.toBeNull())
  const card = within(document.getElementById('agent-holder')!)
  fireEvent.click(card.getByRole('button',{name:'Details / edit'}))
  fireEvent.click(card.getByRole('button',{name:section}))
  const field = await card.findByRole(role,{name:label})
  await waitFor(()=>expect(dirty).toBe(false))
  fireEvent.change(field,{target:{value}})
  await waitFor(()=>expect(dirty).toBe(true))
  fireEvent.click(screen.getByRole('button',{name:/^Retired/}))
  expect(card.queryByRole(role,{name:label})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:/^All/}))
  expect((card.getByRole(role,{name:label}) as HTMLInputElement).value).toBe(value)
  fireEvent.change(card.getByRole(role,{name:label}),{target:{value:baseline}})
  await waitFor(()=>expect(dirty).toBe(false))
  console.log('Verified: '+label+' alone preserves the draft through filtering and releases the workspace guard when reverted.')
})


test('a directory refresh cannot remove an absent agent’s unfinished instructions', async () => {
  const fallback=settingsBoard()
  let removed=false
  const api=(async(path:string,init?:RequestInit)=>{
    if(path==='/agents')return []
    if(path.startsWith('/roster'))return {...ROSTER,agents:ROSTER.agents.filter(agent=>!removed||agent.id!=='never')}
    return fallback(path,init)
  }) as Api
  await openAs(ADMIN,api)
  const card=within(document.getElementById('agent-never')!)
  fireEvent.click(card.getByRole('button',{name:'Details / edit'}))
  fireEvent.click(card.getByRole('button',{name:'Instructions'}))
  fireEvent.click(await card.findByRole('button',{name:'Edit agent additions'}))
  fireEvent.change(card.getByRole('textbox',{name:'Markdown'}),{target:{value:'Still needed'}})
  removed=true
  fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
  await card.findByText(/absent from the latest directory read/)
  expect((card.getByRole('textbox',{name:'Markdown'}) as HTMLTextAreaElement).value).toBe('Still needed')
  console.log('Verified: an agent disappearing from a directory refresh retains its unfinished instructions with an explicit stale-identity notice.')
})


test('an explicit settings link opens a retired agent without hiding its selected section behind the roster filter',async()=>{
 render(<Agents api={settingsBoard()} caller={ADMIN} focus={{id:'retiree',section:'instructions'}} onOpenSection={()=>{}} onOpenTask={()=>{}} project="demo"/>)
 const nav=await screen.findByRole('navigation',{name:'Settings sections for retiree'})
 expect(within(nav).getByRole('link',{name:'Instructions'}).getAttribute('aria-current')).toBe('page')
 expect(within(nav).getByRole('link',{name:'Work'}).getAttribute('href')).toBe('#agent/retiree?section=work&in=demo')
 expect(await screen.findByRole('heading',{name:'Instructions for retiree'})).toBeDefined()
 console.log('Verified: a section link opens the named retired agent directly while bare identity links retain the existing filter behavior.')
})
