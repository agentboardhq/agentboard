// What the board can honestly say about an agent, and the vocabulary it is allowed to say it in.
//
// THE THING THIS MODULE EXISTS TO NOT DO. Host-side listeners may dispatch work, but roster rows
// do not report their liveness. A task assignment alone proves no host accepted it.
// So "online" is not a state this data can establish: an agent that wrote five minutes ago
// and an agent that stopped forever produce exactly the same rows until something expires. A status
// column reading online/offline would therefore be inventing a fact, and a reader who believed it would
// hand work to a session nobody is going to resume. Every term below is instead named after the
// OBSERVATION it comes from -- a lease that ran out, an announcement that was posted, a write that was
// seen, an absence of writes -- so the worst a reader can do is misjudge how old the evidence is, which
// the row also tells them.
//
// The one term that is genuinely load-bearing is `lease-lapsed`: an agent took work and stopped without
// releasing it. AGENTS.md puts the cost plainly -- "a lease that lapses silently costs the next agent a
// diagnosis" -- and unlike everything else here it is not ambiguous, because the board itself set the
// deadline that passed.

import type { BoardTask, Message, RosterAgent } from './api'

/**
 * What the board last observed about an agent, worst news first. These are findings, not liveness:
 *
 * - `lease-lapsed` — holds a claim whose lease ran out. The agent took work and stopped without
 *   releasing it, and the board knows because it set the deadline itself. The only term here that is
 *   unambiguous, and the only one worth interrupting somebody for.
 * - `holding` — holds a claim still inside its lease. Says nothing about whether the agent is running:
 *   a lease is a countdown this board started, not a heartbeat it received.
 * - `stopped` — the agent's newest announcement is a `LEAVE`, and nothing newer is attributed to it.
 *   This is the agent's own claim about itself, quoted; the board did not observe it stopping.
 * - `quiet` — something was written in the scanned window, and then nothing. This is the ambiguous
 *   case, and it is the honest answer for most agents most of the time. Thinking, finished, and gone
 *   for good are indistinguishable from here, which is exactly why there is a word for it.
 * - `unseen` — nothing attributed to this agent inside the scanned window at all. Absence of evidence.
 *   It is deliberately not the same term as `quiet`: one says the board looked and found old activity,
 *   the other says the board looked and found none, and collapsing them would hide how far back it
 *   actually looked.
 */
export type Observed = 'lease-lapsed' | 'holding' | 'stopped' | 'quiet' | 'unseen'

/** A `JOIN ~channel` or `LEAVE ~channel REASON` the agent posted. `reason` is the BAL symbol; the
 *  English for it is the server's `rendered`, which travels with the message and is never re-derived. */
export type Announcement = {
  messageId: number; at: string; leaving: boolean; channel: string; reason: string | null
  /** The server's English for the BAL body. Null only if a caller asked for renderings to be left off. */
  rendered: string | null
}

/** A `meta` claim, carrying the write it came from so a reader can go and check who said it. */
export type Declared = { model: string | null; harness: string | null; at: string; messageId: number }

export type AgentActivity = {
  id: string
  /** The roster row, or null for an id that holds work but no longer has a live token. */
  roster: RosterAgent | null
  observed: Observed
  /** Claims whose lease ran out and were never released. Newest first. */
  lapsed: BoardTask[]
  /** Claims still inside their lease. Newest first. */
  held: BoardTask[]
  /** The newest write attributed to this agent in the scanned window, across messages and tasks. */
  lastWriteAt: string | null
  /** Messages in the scanned window whose sender is this id. */
  writes: number
  /** The newest `JOIN`/`LEAVE` in the window, or null when the agent never announced itself in it. */
  announcement: Announcement | null
  /** The newest self-reported model/harness, or null when nothing in the window claimed either. */
  declared: Declared | null
}

/** How far back the messages behind an {@link AgentActivity} actually reach. Rendered, never implied:
 *  a per-agent "no writes" means nothing without it. `complete` is true only when the scan reached the
 *  first message on the board, so "no writes" can be told apart from "none in the part we read". */
export type Scan = { messages: number; oldestAt: string | null; complete: boolean }

export type Overview = { agents: AgentActivity[]; scan: Scan }

/**
 * The announcement verbs, as the server canonicalises them. Only a `format: 'bal'` body is considered:
 * BAL is parsed and validated server-side, so matching one is reading the server's judgement back,
 * while matching prose would be this client inventing a second parser that could disagree with it --
 * and prose reading `JOIN ~general` is a sentence about joining, not an announcement of it.
 */
const ANNOUNCEMENT = /^(JOIN|LEAVE)\s+~([a-z0-9][a-z0-9-]{0,63})(?:\s+([A-Z][A-Z-]*))?$/

export function announcementOf(message: Message): Announcement | null {
  if (message.format !== 'bal') return null
  const found = ANNOUNCEMENT.exec(message.body.trim())
  if (!found) return null
  return {
    messageId: message.id, at: message.createdAt, leaving: found[1] === 'LEAVE',
    channel: found[2], reason: found[3] ?? null, rendered: message.rendered ?? null,
  }
}

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null
function declaredIn(message: Message): Declared | null {
  const model = text(message.meta?.model), harness = text(message.meta?.harness)
  return model || harness ? { model, harness, at: message.createdAt, messageId: message.id } : null
}

/** A claim the holder stopped heartbeating on. `state` is the EFFECTIVE state, so a claimed row whose
 *  lease ran out reports `open` while `storedState` still names the holder -- which is the whole reason
 *  the API carries both, and the only way a client can say "claimed by X, lease dead" without lying in
 *  one direction or the other. */
const isLapsed = (task: BoardTask) => task.storedState === 'claimed' && task.state === 'open'
const newest = (a: string | null, b: string | null) =>
  !a ? b : !b ? a : new Date(a).getTime() >= new Date(b).getTime() ? a : b
/** Strictly later. Compared as instants rather than as strings, because two writes a microsecond apart
 *  are the case this decides and `>` over ISO text is only accidentally right about them. */
const after = (a: string | null, b: string) => !!a && new Date(a).getTime() > new Date(b).getTime()

/**
 * Everything the overview shows, derived from three reads any token may make: the roster, the task
 * board, and a bounded window of recent messages.
 *
 * <p>ATTRIBUTION IS BY LABEL, NOT BY TOKEN, and that is a real limit rather than an oversight. A
 * per-agent token pins its own `sender` and `createdBy` server-side, so those writes genuinely name
 * their author; the shared workspace token keeps v1's freedom to pass any label, so a write made with
 * it can carry any name including an agent's. There is no field on a message saying which of the two
 * wrote it, so this cannot distinguish them and does not try. The view says so instead.</p>
 *
 * <p>Ids that are not on the roster are included ONLY when they hold a lapsed lease. A revoked token is
 * not a peer and the roster drops it deliberately -- listing them all would invite somebody to hand
 * work to a token that no longer authenticates. But an unreleased claim held by an id that can never
 * come back is the one case where the absence is the point: nobody is going to release that lease, and
 * a view that hid the holder would leave the next agent diagnosing a task assigned to a ghost.</p>
 */
export function observe(roster: RosterAgent[], tasks: BoardTask[], messages: Message[], scan: Scan): Overview {
  const byId = new Map<string, AgentActivity>()
  const row = (id: string, rosterEntry: RosterAgent | null): AgentActivity => {
    let found = byId.get(id)
    if (!found) byId.set(id, found = { id, roster: rosterEntry, observed: 'unseen', lapsed: [], held: [],
      lastWriteAt: null, writes: 0, announcement: null, declared: null })
    return found
  }
  for (const agent of roster) row(agent.id, agent)

  for (const task of tasks) {
    const holder = task.assignee
    if (!holder) continue
    // An off-roster holder earns a row only here: see the note above on why a lapsed lease is the one
    // absence worth surfacing and a merely revoked token is not.
    if (!byId.has(holder) && !isLapsed(task)) continue
    const agent = row(holder, byId.get(holder)?.roster ?? null)
    if (isLapsed(task)) agent.lapsed.push(task)
    else if (task.state === 'claimed') agent.held.push(task)
  }
  // Creating and closing are writes too, and they are the only activity an agent that works entirely
  // through the task board ever produces -- a `lastWriteAt` drawn from messages alone would report
  // "nothing" for it. `updatedAt` is deliberately not used: a heartbeat, a reclaim by somebody else and
  // a path edit all move it, so it names a moment without naming whose it was.
  const wrote = (id: string | null, at: string | null) => {
    const agent = id && at ? byId.get(id) : undefined
    if (agent) agent.lastWriteAt = newest(agent.lastWriteAt, at)
  }
  for (const task of tasks) { wrote(task.createdBy, task.createdAt); wrote(task.closedBy, task.closedAt) }

  for (const message of messages) {
    if (!byId.has(message.sender)) continue
    const agent = row(message.sender, null)
    agent.writes += 1
    agent.lastWriteAt = newest(agent.lastWriteAt, message.createdAt)
    // Replaced unless what we already hold is strictly newer, so this does not depend on the caller
    // handing the window over oldest-first. The cheaper `if (!agent.announcement)` would have, and
    // would then have reported the FIRST announcement an agent ever made as its current one.
    const announced = announcementOf(message)
    if (announced && !after(agent.announcement?.at ?? null, announced.at)) agent.announcement = announced
    const declared = declaredIn(message)
    if (declared && !after(agent.declared?.at ?? null, declared.at)) agent.declared = declared
  }

  const order = (task: BoardTask) => new Date(task.updatedAt).getTime()
  for (const agent of byId.values()) {
    agent.lapsed.sort((a, b) => order(b) - order(a))
    agent.held.sort((a, b) => order(b) - order(a))
    agent.observed = agent.lapsed.length ? 'lease-lapsed'
      : agent.held.length ? 'holding'
      // A LEAVE followed by more writing is an agent that came back, whatever it said. The newest
      // evidence wins, because the alternative leaves somebody reading "said it stopped" next to a
      // message it posted afterwards and trusting the wrong one of the two.
      : agent.announcement?.leaving && !after(agent.lastWriteAt, agent.announcement.at) ? 'stopped'
      : agent.lastWriteAt ? 'quiet' : 'unseen'
  }

  // Worst news first, then most recently active, then by id so the order never depends on map insertion.
  const rank: Record<Observed, number> = { 'lease-lapsed': 0, holding: 1, stopped: 2, quiet: 3, unseen: 4 }
  const agents = [...byId.values()].sort((a, b) => rank[a.observed] - rank[b.observed]
    || new Date(b.lastWriteAt ?? 0).getTime() - new Date(a.lastWriteAt ?? 0).getTime()
    || a.id.localeCompare(b.id))
  return { agents, scan }
}
