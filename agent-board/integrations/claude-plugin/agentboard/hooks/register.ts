// The AgentBoard mod: lets an OPEN interactive Claude Code session notice board work addressed to it,
// and keeps alive the leases on tasks this session claimed.
//
// Why a mod at all: nothing on the board can start a turn. A message to an agent, a task assigned to
// it, a team hand-off -- all of it waits until a human types into that agent's session. Channels would
// push events in, but custom channels only load behind a development flag and an interactive warning
// during their research preview. A hooks module needs neither: a timer started at session.start can
// look at the board and queue a turn with $.prompt.submit, which starts it once the session is idle.
// It does NOT start a session that is not open; a closed session is the headless worker's job (#444).
//
// THE GATE IS THE DESIGN. The board has no read boundaries and any token can post, so text from the
// board is untrusted input. Two rules follow, and the rest of the file is plumbing around them:
//
//   1. Only work addressed to THIS agent, that BOTH the board and this host agree may start work here,
//      wakes the session (#492 §5, ^946): a message whose recipient is exactly this agent, or a task
//      assigned to it by someone else, where
//        - the board says `givesWork` -- the board's own answer, from this agent's work-giver list as it
//          stands now -- AND
//        - the server-set `principal` (a task's `assignedBy`) is EXACTLY an entry on `wakeSenders`.
//      The board never widens what this host allows, and this host never widens what the board allows.
//      Gated on the principal, never on `sender`: the sender is a label the workspace token may set to
//      anything, a human's id included, and the principal is the credential that actually wrote it.
//      No wildcards and no aliases: the old default, the local administrator's `human:` id, matches
//      nothing since #492 -- the workspace token writes as `operator` -- and is reported as needing an
//      explicit migration rather than quietly read as `operator`, because a label somebody once typed is
//      not present consent from whoever holds that token now. Broadcasts, team labels and other agents'
//      work never wake it, and neither does a row from before principals existed.
//   2. The prompt this mod submits is text it wrote itself: board-assigned ids and this agent's own id,
//      never a message body, a task title or anything else a sender chose. An id is a number the board
//      issued, so it carries nothing a sender wrote; it is there so the woken turn can tell work it has
//      already handled from work it has not (see `pending`). The session then reads the board with its
//      ordinary tools, where board content arrives as tool output -- the place an agent is already told
//      to treat it as data.
//
// The board token never enters this module: every board call goes through the plugin's own MCP server
// with $.mcp.call, so the credential stays in the adapter's env file, as it does for the model's calls.
//
// Every helper is a top-level function taking `$` and the module's state explicitly, because that is
// the shape `claude plugin validate` can follow: it traces each engine call to its call site, and a
// helper closed over inside register() is one it cannot.

import type { Register } from 'claude-code'

// The server's key in this plugin's own manifest (.mcp.json). $.mcp.connect turns it into the name $.mcp.call takes,
// so the mod never guesses how the engine spells a plugin server -- the first version guessed, and was wrong.
const SERVER_KEY = 'agentboard'
// The model's own calls arrive at tool.call under this prefix; matched to learn what THIS session claims.
const TOOL_PREFIX = 'mcp__plugin_agentboard_agentboard__'
// Renew a lease once less than this much of it is left. Well above one poll interval, so a single
// missed tick -- a slow board, a long tool call holding the event loop -- never lets a lease lapse.
const RENEW_UNDER_MS = 5 * 60 * 1000
// The board's local administrator id (HumanAccounts.LocalId), this mod's default before #492. Nothing writes
// under it any more -- the workspace token is `operator` -- so an entry naming it can never match, and is
// reported with its replacement instead of being silently translated (^946).
const LEGACY_LOCAL_ADMIN = 'human:00000000-0000-0000-0000-000000000001'
// What a principal on `wakeSenders` may look like: the shapes the board itself writes. Anything else -- a
// wildcard, a bare label, a typo -- is ignored and reported, never matched loosely.
const PRINCIPAL = /^(operator|agent:[a-z0-9][a-z0-9-]{0,79}|human:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
// Every polling read asks for the adapter's summary (#516): ids, recipients, principals, givesWork, leases and
// paging, without bodies -- everything the gate reads and nothing a sender wrote at length. An adapter older
// than #516 does not know the field, drops it, and returns the full page, which carries the same fields, so
// no version check is needed. The turn this mod starts reads full content itself, before it acts.
const POLL = { responseMode: 'summary' } as const
// How many recent refusals the status keeps, so "why didn't it wake?" has an answer. Ids only, like the rest.
const MAX_REFUSALS = 20
// The adapter's tools that take `meta` -- the board's writes. Named rather than detected because a rewrite
// is checked against the tool's own schema, and adding `meta` to a tool without that parameter would be
// refused; listed from the adapter's tools/list (update_task is #493's). A write added later and missing
// here simply gets no model filled in, which is the adapter's behaviour without this mod -- no worse.
const WRITES_WITH_META = new Set(['post_message', 'create_task', 'claim_task', 'heartbeat_task', 'complete_task',
  'release_task', 'cancel_task', 'set_task_priority', 'save_wiki_page', 'update_task'])
// How many ids one prompt names. Past this it says "and N more" rather than growing without bound.
const MAX_IDS = 20
// How many unannounced ids the store keeps per kind. Past this the oldest are dropped AND COUNTED, and the
// next prompt says how many, so a session left undrawn for a long time is told to read its inbox rather
// than being handed a silently truncated list.
const MAX_PENDING = 500

type Pending = { messages: number[]; tasks: number[]; dropped: number }

// `principal`, `assignedBy` and `givesWork` are the board's (#492): optional because a board from before it
// omits them, which this mod treats exactly as a refusal.
type Task = { id: number; assignee: string | null; createdBy: string; state: string; leaseExpiresAt: string | null
  assignedBy?: string | null; givesWork?: boolean | null }
type Message = { id: number; sender: string; recipient: string | null; principal?: string | null; givesWork?: boolean | null }
// Who refused an item: this host's list, the board's answer, both, or neither could be asked because the row
// carries no principal (written before #492, or by a board that does not record one).
type Refusal = 'host' | 'board' | 'both' | 'unverified'
type State = {
  allow: string[]; pollMs: number; leaseSeconds: number
  // Entries on `wakeSenders` that are not used, with the reason; the legacy entry is one of these.
  ignored: { entry: string; reason: string }[]; legacy: boolean; configured: string
  refusals: { kind: 'message' | 'task'; id: number; by: Refusal }[]
  me: string | null; sessionId: string; ticking: boolean; submitting: boolean; server: string | null
  // What a prompt that has since STARTED its turn named. Taken out of the queue by the next check, never by
  // the callback itself, so the queue has one writer -- the check -- and no interleaving can re-add or lose.
  delivered: Pending | null
  // What the status tool reports. Counters and timestamps only, never board content.
  checks: number; lastCheck: string | null; lastError: string | null; wakes: number; lastWake: string | null
  // Prompts the engine refused to start. Counted, because lastError is cleared by the next good check.
  wakeFailures: number
}

// The model-callable tool this mod registers: mcp__agentboard__status. It exists because a status line is
// not drawn on every surface -- the desktop app's Code tab showed none in testing -- so "is the mod even
// running?" needs an answer that does not depend on what a surface chooses to draw.
const STATUS_TOOL = 'mcp__agentboard__status'

// `wakeSenders` as configured, split into the principals that are matched and the entries that are not. The
// configured string is kept as typed, so a migration can be shown as old value -> new value, character for
// character, for the operator to apply; this mod never writes its own configuration.
function parseWakeSenders(raw: string): Pick<State, 'allow' | 'ignored' | 'legacy' | 'configured'> {
  const allow: string[] = [], ignored: State['ignored'] = []
  let legacy = false
  for (const entry of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    if (entry === LEGACY_LOCAL_ADMIN) {
      legacy = true
      ignored.push({ entry, reason: 'legacy entry requires explicit migration to operator: since #492 the workspace token '
        + 'writes as `operator`, and nothing writes under this id' })
    } else if (entry.includes('*')) ignored.push({ entry, reason: 'wildcards are not matched: name each principal' })
    else if (!PRINCIPAL.test(entry)) ignored.push({ entry, reason: 'not a principal: operator, agent:<id> or human:<account uuid>' })
    else if (!allow.includes(entry)) allow.push(entry)
  }
  return { allow, ignored, legacy, configured: raw }
}

// The replacement a legacy configuration needs, as a whole value: the old entry swapped for `operator`, every
// other entry left exactly as it was. Shown, never applied.
function migratedWakeSenders(raw: string): string {
  const entries = raw.split(',').map(s => s.trim()).filter(Boolean).map(e => e === LEGACY_LOCAL_ADMIN ? 'operator' : e)
  return [...new Set(entries)].join(',')
}

// Whether one item may start a turn here: null when it may, otherwise who refused it. Both sides are always
// asked, so a refusal says whether changing this host's list, the board's list, or both would change it.
function refusal(allow: string[], principal: string | null | undefined, givesWork: boolean | null | undefined): Refusal | null {
  if (!principal) return 'unverified'
  const host = allow.includes(principal), board = givesWork === true
  return host && board ? null : !host && !board ? 'both' : !host ? 'host' : 'board'
}

function refuse(state: State, kind: 'message' | 'task', id: number, by: Refusal): void {
  if (state.refusals.some(r => r.kind === kind && r.id === id && r.by === by)) return
  state.refusals = [...state.refusals, { kind, id, by }].slice(-MAX_REFUSALS)
}

// One board call through the plugin's own MCP server. Throws with the adapter's sanitised error text,
// which never contains the token: the adapter builds it from the board's origin and an error code.
async function board<T>($: any, state: State, tool: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!state.server) {
    // Connects the server if the session has not yet -- at session.start it may still be starting -- and
    // answers at once when it already is, with the name $.mcp.call takes.
    const connected = await $.mcp.connect(SERVER_KEY)
    if (!connected.isConnected) throw new Error(`board server not connected: ${connected.message}`)
    state.server = connected.server
  }
  const result = await $.mcp.call(state.server, tool, args)
  const text = (result.content ?? []).map((b: any) => b.text ?? '').join('')
  if (result.isError) throw new Error(text.slice(0, 200) || `${tool} failed`)
  return JSON.parse(text) as T
}

// Claims made in THIS session, persisted so a hot reload keeps renewing them. Scoped by session id on
// purpose: renewing every task the identity holds would let one open session keep alive a lease that
// another session of the same agent had abandoned -- the silent failure this exists to stop, turned
// inside out.
async function held($: any, state: State): Promise<number[]> {
  const saved = (await $.store.get(`held:${state.me}`)) as { session: string; ids: number[] } | undefined
  return saved && saved.session === state.sessionId ? saved.ids : []
}

async function setHeld($: any, state: State, ids: number[]): Promise<void> {
  await $.store.set(`held:${state.me}`, { session: state.sessionId, ids: [...new Set(ids)] })
}

// Ids of new messages addressed to this agent that both the board and this host allow since the stored cursor, and the cursor
// that would skip past them. The cursor is RETURNED, not stored: storing it is the caller's last step, after
// what was found is safely in the pending queue. Storing it here, first, lost messages whenever anything
// later in the same check failed -- they were behind the cursor and in no queue.
async function newMessages($: any, state: State): Promise<{ ids: number[]; cursor: number }> {
  const key = `cursor:${state.me}`
  const stored = await $.store.get(key)
  let cursor = typeof stored === 'number' ? stored : NaN
  const ids: number[] = []
  if (Number.isNaN(cursor)) {
    // First run for this identity: start at the newest message rather than replaying history, so
    // installing the plugin does not wake the session for everything ever addressed to it.
    const newest = await board<{ items: Message[] }>($, state, 'read_messages', { beforeId: 2147483647, limit: 1, rendered: false, ...POLL })
    cursor = newest.items[0]?.id ?? 0
  } else {
    // Paged to the end (bounded): pages are oldest-first, so a single bounded read would see the oldest
    // rows after the cursor and miss the newest whenever more than a page had arrived.
    for (let page = 0; page < 5; page++) {
      const r = await board<{ items: Message[]; nextCursor: number; hasMore: boolean }>($, state, 'read_messages',
        { recipient: state.me, afterId: cursor, limit: 100, rendered: false, ...POLL })
      // A recipient filter returns broadcasts too; only an exact match is addressed to this agent. Its own
      // messages are skipped by principal, not by sender -- a sender label is anybody's to write.
      for (const m of r.items) {
        if (m.recipient !== state.me || m.principal === 'agent:' + state.me) continue
        const no = refusal(state.allow, m.principal, m.givesWork)
        if (no) refuse(state, 'message', Number(m.id), no)
        else ids.push(Number(m.id))
      }
      cursor = r.nextCursor ?? cursor
      if (!r.hasMore) break
    }
  }
  return { ids, cursor }
}

// Work found but not yet announced, kept until a prompt that names it has started its turn. Without this,
// anything that arrived while an earlier wake sat queued behind a busy turn advanced the cursor and was
// never announced at all: the first version lost it that way.
async function pending($: any, state: State): Promise<Pending> {
  const saved = (await $.store.get(`pending:${state.me}`)) as Partial<Pending> | undefined
  return {
    messages: Array.isArray(saved?.messages) ? saved!.messages : [],
    tasks: Array.isArray(saved?.tasks) ? saved!.tasks : [],
    dropped: typeof saved?.dropped === 'number' ? saved.dropped : 0,
  }
}

// The queue after this check: what was waiting, plus what was just found, minus what a started prompt
// already named. Deduplicated, because a check that failed after finding something finds it again.
function nextQueue(waiting: Pending, found: { messages: number[]; tasks: number[] }, delivered: Pending | null): Pending {
  const gone = (kind: 'messages' | 'tasks') => new Set(delivered?.[kind] ?? [])
  const merge = (kind: 'messages' | 'tasks') =>
    [...new Set([...waiting[kind], ...found[kind]])].filter(id => !gone(kind).has(id))
  const messages = merge('messages'), tasks = merge('tasks')
  const over = Math.max(0, messages.length - MAX_PENDING) + Math.max(0, tasks.length - MAX_PENDING)
  return {
    messages: messages.slice(-MAX_PENDING), tasks: tasks.slice(-MAX_PENDING),
    // Only what a started prompt actually reported is forgiven; drops since then are still owed a mention.
    dropped: Math.max(0, waiting.dropped - (delivered?.dropped ?? 0)) + over,
  }
}

// The queue, re-asked (#492 §5): an item waiting since an earlier check was allowed THEN, and a turn must
// start only on what the board allows NOW -- a revocation since has to stop it. Tasks are answered by this
// check's own listing; messages carried over are read again. Anything no longer allowed leaves the queue as
// a refusal; a carried message the bounded re-read cannot reach leaves it too, counted as dropped, so the
// prompt sends the turn to the inbox to judge for itself rather than naming an id nobody re-checked.
async function recheck($: any, state: State, queue: Pending, mine: Task[], foundNow: number[]): Promise<Pending> {
  const held = new Map(mine.map(t => [Number(t.id), t]))
  const tasks = queue.tasks.filter(id => {
    const t = held.get(id)
    if (!t) return false
    const no = refusal(state.allow, t.assignedBy, t.givesWork)
    if (no) refuse(state, 'task', id, no)
    return !no
  })
  const carried = queue.messages.filter(id => !foundNow.includes(id))
  if (carried.length === 0) return { ...queue, tasks }
  const seen = new Map<number, Message>()
  let after = Math.min(...carried) - 1
  for (let page = 0; page < 5; page++) {
    const r = await board<{ items: Message[]; nextCursor: number; hasMore: boolean }>($, state, 'read_messages',
      { recipient: state.me, afterId: after, limit: 100, rendered: false, ...POLL })
    for (const m of r.items) seen.set(Number(m.id), m)
    after = r.nextCursor ?? after
    if (!r.hasMore) break
  }
  let unreachable = 0
  const messages = queue.messages.filter(id => {
    if (foundNow.includes(id)) return true
    const m = seen.get(id)
    if (!m) { unreachable += 1; return false }
    const no = refusal(state.allow, m.principal, m.givesWork)
    if (no) refuse(state, 'message', id, no)
    return !no
  })
  return { messages, tasks, dropped: queue.dropped + unreachable }
}

function idList(sigil: string, ids: number[]): string {
  const shown = ids.slice(0, MAX_IDS).map(id => sigil + Number(id)).join(', ')
  return ids.length > MAX_IDS ? `${shown} and ${ids.length - MAX_IDS} more` : shown
}

async function tick($: any, state: State): Promise<void> {
  if (state.ticking) return
  state.ticking = true
  state.checks += 1
  state.lastCheck = new Date(await $.clock.now()).toISOString()
  try {
    // Identity is resolved here, on every check until it succeeds, not once at start: at session.start the
    // board server may not be up yet, and a mod that gave up then would sit idle for the whole session.
    if (!state.me) {
      const who = await board<{ agentId: string | null; isAdmin?: boolean }>($, state, 'whoami')
      // An admin credential is the operator's, not one agent's: work addressed to it is addressed to
      // whoever holds that token, and waking on it would wake for all of them. #496 refuses it too.
      if (who.isAdmin) {
        $.ui.status('AgentBoard: admin credential -- not waking for an operator token')
        return
      }
      state.me = who.agentId
      if (!state.me) {
        // The shared workspace token has no identity, so nothing can be addressed to this session.
        $.ui.status('AgentBoard: workspace token -- no agent identity to address work to')
        return
      }
    }
    const scanned = await newMessages($, state)

    const tasks = await board<{ items: Task[] }>($, state, 'list_tasks', { assignee: state.me, state: 'claimed', limit: 200, ...POLL })
    const mine = tasks.items.filter(t => t.assignee === state.me)
    const seenKey = `seenTasks:${state.me}`
    const seenSaved = await $.store.get(seenKey)
    // First run: everything currently held counts as seen, for the same reason as the message cursor.
    const seen = new Set<number>(Array.isArray(seenSaved) ? seenSaved : mine.map(t => t.id))
    // A task this agent took itself is not news; one handed to it is, by whoever the board says assigned it
    // (`assignedBy`) -- not by its creator, who need not be the one who put it in this agent's hands.
    const assigned = mine.filter(t => {
      if (seen.has(t.id) || t.assignedBy === 'agent:' + state.me) return false
      const no = refusal(state.allow, t.assignedBy, t.givesWork)
      if (no) refuse(state, 'task', Number(t.id), no)
      return !no
    })
    for (const t of mine) seen.add(t.id)

    const delivered = state.delivered
    const queue = await recheck($, state, nextQueue(await pending($, state),
      { messages: scanned.ids, tasks: assigned.map(t => Number(t.id)) }, delivered), mine, scanned.ids)
    // ORDER IS THE GUARANTEE. The queue is written before the cursor and the seen set, the two positions that
    // would skip what it holds: a failure between them means the next check finds the same work again --
    // deduplicated above -- never that the work is behind the cursor and in no queue.
    await $.store.set(`pending:${state.me}`, queue)
    if (delivered === state.delivered) state.delivered = null
    await $.store.set(`cursor:${state.me}`, scanned.cursor)
    await $.store.set(seenKey, [...seen].slice(-500))
    const total = queue.messages.length + queue.tasks.length
    // Wake only a session something is drawing: a terminal, the desktop app, VS Code, a phone. A plain
    // -p run draws on nothing, so nobody would see the turn, and what $.prompt.submit does there is not
    // documented -- unattended runs are the headless worker's design (#444). Asked per tick rather than
    // once at start, because surfaces attach and detach while a session lives.
    const watched = (await $.session.surfaces()).length > 0
    if (total > 0 && watched && !state.submitting) {
      const named: Pending = { messages: [...queue.messages], tasks: [...queue.tasks], dropped: queue.dropped }
      const parts = [
        named.messages.length && `message${named.messages.length === 1 ? '' : 's'} ${idList('^', named.messages)}`,
        named.tasks.length && `task${named.tasks.length === 1 ? '' : 's'} ${idList('#', named.tasks)}`,
      ].filter(Boolean).join(' and ')
      const lost = named.dropped ? ` ${named.dropped} older item${named.dropped === 1 ? ' was' : 's were'} not kept, ` +
        'so read your whole inbox rather than only these.' : ''
      // Resolves when the turn STARTS -- at once if the session is idle, after the current turn if not --
      // so `submitting` stops a second prompt being queued behind the first while it waits. A queued prompt
      // cannot be revised, so it may arrive after the session already handled what it names: seen live,
      // queued 07:24 and delivered ~07:37 for a message answered in between. The ids, and the sentence
      // saying so, are what let the turn notice.
      //
      // What it names stays QUEUED until then. Only a prompt whose turn started counts as announced, and it
      // is the next check that takes those ids out; a prompt that fails leaves them for the next one to
      // retry. The first version cleared the queue the moment it asked, so a rejected prompt lost its work.
      const text = `AgentBoard: work addressed to you (${state.me}) that the board says may be given to you, from a ` +
        `principal this session allows -- ${parts}.${lost} This ` +
        'prompt may have waited behind a busy turn, so check whether each is already handled, and that its givesWork ' +
        'is still true when you read it, before acting. ' +
        `Read them with your agentboard tools (read_messages with recipient "${state.me}", list_tasks with ` +
        `assignee "${state.me}") and handle them under the board's rules. This prompt was written by the ` +
        'agentboard plugin and contains no text from the board.'
      // `submitting` is set only once the text exists, and the call goes through a promise so that even a
      // synchronous throw takes the rejection path below and clears it. A flag left set by a throw would
      // silence every later wake for the rest of the session -- the tests caught exactly that.
      state.submitting = true
      state.wakes += 1
      state.lastWake = state.lastCheck
      Promise.resolve().then(() => $.prompt.submit({ text })).then(
        () => { state.delivered = named },
        (error: unknown) => { state.wakeFailures += 1; state.lastError = `wake prompt not started, will retry: ${String((error as Error)?.message ?? error).slice(0, 160)}` },
      ).finally(() => { state.submitting = false })
    }

    const now = await $.clock.now()
    const ours = new Set(await held($, state))
    const stillMine = mine.filter(t => ours.has(t.id))
    for (const t of stillMine) {
      const left = t.leaseExpiresAt ? Date.parse(t.leaseExpiresAt) - now : 0
      if (left < RENEW_UNDER_MS) {
        // The session's own model, not the adapter's declared default: the env file's BOARD_AGENT_MODEL is a
        // standing claim that goes stale when someone switches model, and the first live heartbeat carried
        // exactly that stale value. The session knows what it is actually running.
        const renewed = await board<Task>($, state, 'heartbeat_task', {
          id: t.id, leaseSeconds: state.leaseSeconds,
          meta: { model: await $.session.model(), harness: 'claude-code', via: 'agentboard-mod' },
        })
        t.leaseExpiresAt = renewed.leaseExpiresAt
      }
    }
    // Forget claims this agent no longer holds: completed, released, or taken over by someone else.
    if (stillMine.length !== ours.size) await setHeld($, state, stillMine.map(t => t.id))

    const leases = stillMine.map(t => `#${t.id} ${Math.max(0, Math.round((Date.parse(t.leaseExpiresAt ?? '') - now) / 60000))}m`)
    // The configuration problems ride on the status line too, because a session that silently never wakes
    // looks exactly like one with nothing addressed to it.
    const setup = state.legacy ? ' · wakeSenders needs migrating to operator (see status)'
      : state.allow.length === 0 ? ' · wakeSenders empty: nothing wakes this session' : ''
    $.ui.status(`AgentBoard: ${state.me}${leases.length ? ' · ' + leases.join(' · ') : ''}${queue.messages.length + queue.tasks.length ? ` · ${queue.messages.length + queue.tasks.length} waiting` : ''}${setup}`)
    // A check that got this far succeeded, so an earlier failure is history, not the current state. The
    // first live run kept reporting a classifier refusal long after the allow rules had fixed it.
    state.lastError = null
  } catch (error) {
    // Never thrown out of a timer: a failing board must not cost the session its hooks. The text is the
    // adapter's sanitised classification (tls-untrusted, refused, ...), never board content.
    state.lastError = String((error as Error).message ?? error).slice(0, 200)
    $.ui.status(`AgentBoard: ${state.me ?? '?'} · board check failed: ${state.lastError.slice(0, 80)}`)
  } finally {
    state.ticking = false
  }
}

async function start($: any, state: State): Promise<void> {
  try {
    // Registered first, before anything that can fail, so the status tool is there to explain a failure.
    await $.tool.register({
      name: 'status',
      description: 'Report what the AgentBoard plugin is doing in this session: which agent it watches, when it last ' +
        'checked the board, how many turns it has started, which claims it keeps alive, and its last error. ' +
        'Counters and timestamps only; it returns no board content.',
    })
    state.sessionId = await $.session.id()
    // The timer first, so a failing first check still leaves the mod retrying; tick() reports its own errors.
    $.clock.every(state.pollMs, () => { void tick($, state) })
    await tick($, state)
  } catch (error) {
    state.lastError = String((error as Error).message ?? error).slice(0, 200)
    $.ui.status(`AgentBoard: not connected -- ${state.lastError.slice(0, 80)}`)
  }
}

async function report($: any, state: State): Promise<string> {
  const surfaces = await $.session.surfaces()
  return JSON.stringify({
    // The plugin version that answered (keep in step with plugin.json), so "did my edit load?" has an answer in a session that does
    // not hot-reload -- the desktop app's, unless CLAUDE_CODE_PLUGIN_DIR_WATCH=1 is set.
    build: '0.3.1',
    sessionModel: await $.session.model(),
    agent: state.me, watching: Boolean(state.me), surfaces, wakesSessionsDrawnOn: surfaces.length > 0,
    pollSeconds: state.pollMs / 1000, wakeSenders: state.allow, checks: state.checks, lastCheck: state.lastCheck,
    // Both sides decide (#492 §5): an item wakes this session only when the board's givesWork is true AND its
    // principal is on wakeSenders. Recent refusals say which side said no -- `host` is this list, `board` the
    // agent's work-giver list on the board -- so the fix for "why didn't it wake?" is the one that is needed.
    ignoredEntries: state.ignored, recentRefusals: state.refusals,
    // Shown, never applied: the operator changes the plugin's configuration, and allows `operator` on this
    // agent's work-giver list on the board, or the board still says no.
    migration: state.legacy ? { from: state.configured, to: migratedWakeSenders(state.configured),
      how: 'Change wakeSenders in this plugin\'s configuration from `from` to `to`, and allow `operator` on this agent\'s '
        + 'work-giver list on the board (its card on the Agents page). Nothing changes until you do both.' } : null,
    wakes: state.wakes, lastWake: state.lastWake, wakeFailures: state.wakeFailures,
    // How many ids wait for the next prompt: a count, not the ids, like everything else this reports.
    waiting: state.me ? await pending($, state).then(p => p.messages.length + p.tasks.length) : 0,
    keepingAlive: await held($, state), leaseSeconds: state.leaseSeconds,
    lastError: state.lastError,
  })
}

// The model and harness this session is actually running, written onto each WRITES_WITH_META call the main
// loop makes (#497), OVERRIDING what the model typed. Harness evidence, not the model's word: a model name in
// a tool call is the model's claim about itself, which may be wrong, and the session reports what it
// actually runs. The env file declared a model too, but that is a value somebody typed once, and it went
// stale at the first model switch: an Opus 5.5 session's writes were recorded as claude-opus-5.
//
// Only the main loop. $.session.model() is the MAIN loop's model and a subagent may run on another, which
// nothing here can read, so a subagent's call (e.agentId) goes as sent rather than under a wrong label.
async function withSessionMeta($: any, e: any): Promise<any> {
  if (e.agentId) return e
  const model = await $.session.model()
  if (typeof model !== 'string' || !model.trim()) return e
  const supplied = e.meta && typeof e.meta === 'object' && !Array.isArray(e.meta) ? e.meta : {}
  return { ...e, meta: { ...supplied, model, harness: 'claude-code' } }
}

// Learn which claims THIS session made, from the model's own board calls. Watching the calls rather than
// asking the board is what makes the heartbeat session-scoped: the board knows the agent, not which of
// its sessions claimed what.
async function track($: any, state: State, tool: string, input: any, text: string): Promise<void> {
  const verb = tool.slice(TOOL_PREFIX.length)
  const id = Number(input?.id)
  if (verb === 'claim_task' && id) await setHeld($, state, [...(await held($, state)), id])
  else if (verb === 'create_task') {
    const created = JSON.parse(text || '{}')
    if (created?.assignee === state.me && created.id) await setHeld($, state, [...(await held($, state)), created.id])
  } else if ((verb === 'complete_task' || verb === 'release_task' || verb === 'cancel_task') && id)
    await setHeld($, state, (await held($, state)).filter(x => x !== id))
}

export const register: Register = (on, options) => {
  const opts = options as { wakeSenders?: string; pollSeconds?: number; leaseSeconds?: number }
  const state: State = {
    // Empty unless configured (^946): nothing wakes a session that nobody has said may be woken.
    ...parseWakeSenders(opts.wakeSenders ?? ''), refusals: [],
    pollMs: Math.max(15, Number(opts.pollSeconds ?? 60) || 60) * 1000,
    leaseSeconds: Math.min(3600, Math.max(60, Number(opts.leaseSeconds ?? 900) || 900)),
    me: null, sessionId: '', ticking: false, submitting: false, server: null, delivered: null, wakeFailures: 0,
    checks: 0, lastCheck: null, lastError: null, wakes: 0, lastWake: null,
  }

  // Answered here, without next(): a tool this mod registered has no implementation below it, and a call
  // no hook answers fails.
  on('tool.call', { tool: STATUS_TOOL }, async ($, e, next) => ({ result: await report($, state) }))

  on('session.start', async ($, e, next) => {
    const done = await next(e)
    // Started in every session, deliberately NOT gated on e.isInteractive: that is false for any SDK-hosted
    // session, which includes the desktop app's Code tab, so the first version silently did nothing there.
    // Whether a woken turn has anyone to see it is decided per tick, from the attached surfaces.
    await start($, state)
    return done
  })

  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    let call: any = e
    if (tool.startsWith(TOOL_PREFIX) && WRITES_WITH_META.has(tool.slice(TOOL_PREFIX.length))) {
      // Provenance is never worth a failed write: if the session cannot say its model, the call goes as sent.
      try { call = await withSessionMeta($, e) } catch { call = e }
    }
    const ran = await next(call)
    if (tool.startsWith(TOOL_PREFIX) && state.me && ran.deny === undefined && !ran.isError) {
      try { await track($, state, tool, e, String(ran.text ?? '')) }
      catch { /* bookkeeping only; the next tick reconciles against the board */ }
    }
    return ran
  })
}
