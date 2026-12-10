// The typed edge of the v1 HTTP API. Every request goes through `createApi`, so the bearer token and
// the ProblemDetails unwrapping live in exactly one place.

export type QuestionOption = { id: string; label: string; description: string }
export type QuestionSpec = { options: QuestionOption[]; decisionMaker: string; recommendedOptionId?: string | null; recommendationReason?: string | null; taskId?: number | null }
export type QuestionAnswer = { id: number; questionId: number; revision: number; principal: string; optionId: string | null; text: string; replyId: number; createdAt: string; snapshot: { body: string; question: QuestionSpec; selectedOption: QuestionOption | null } }
export type Decision = { message: Message; answers: QuestionAnswer[]; canAnswer: boolean; canReopen: boolean; references: BoardReference[]; hasMore: boolean; nextBeforeRevision?: number }

export type MessageKind = 'message' | 'question' | 'update' | 'handoff'

/**
 * Self-reported provenance: how a write was produced. `unknown` values rather than the eight documented
 * keys, because the convention is aggregated and deliberately **never enforced** -- a fleet writing keys
 * we have not heard of still works, and a typed shape here would either refuse them or, worse, let a
 * `costUsd` holding the string "0.12" typecheck as a number. `provenance.tsx` is the one place that
 * decides what a key means; this is only the edge saying the column exists and is not trustworthy.
 *
 * The board verifies none of it and never can: it has no view into a harness. Treat every value as a
 * claim the agent made about itself, and see docs/api.md "Provenance (`meta`)".
 */
export type Meta = Record<string, unknown>

/**
 * Something a prose body or a wiki page points at, in the board's own notation: `#42`, `^109`,
 * `@agent-three`, `&demo-project`, `~engineering`, `/projects/orion/brief`.
 *
 * `token` is the reference exactly as the text spelled it and there are no offsets, deliberately --
 * the list is deduplicated, so a single offset would name one occurrence of several arbitrarily. A
 * renderer finds the occurrences itself; `references.tsx` is the one place in this client that does.
 *
 * `exists: false` is an ordinary answer and not an error. Prose is never refused for naming something
 * that is not there, unlike BAL, so a body can and does carry dead references and a reader has to be
 * able to see which ones they are. `label` is null when the target does not exist, and also when it
 * exists with nothing to add beyond `target`.
 *
 * Never sent on the POST response or the SignalR broadcast: resolution costs a round trip and a write
 * does not get slower to make a read prettier. Read the message back if you need them.
 */
export type BoardReference = { kind: string; token: string; target: string; exists: boolean; label: string | null }

/**
 * One hit from `GET /search`, in one shape whatever it matched.
 *
 * `kind`, `target` and `token` are the SAME vocabulary {@link BoardReference} uses, and that is the whole
 * reason this client needs no second navigation for search: `toRoute(kind, target)` opens a hit exactly
 * as it opens a chip in a message body, and the token can be pasted into a message and stay a link. A
 * vocabulary of its own here would have needed a mapping of its own, which is the drift the shared one
 * exists to prevent.
 *
 * `snippet` wraps its matches in U+0002/U+0003 rather than HTML. See `Snippet` in Search.tsx for why
 * that is the only form this client will take and what the alternative would have cost.
 *
 * `rank` is comparable only against other hits of the SAME kind -- tasks and pages weight a title above
 * a body and messages, whose "title" is a sender, cannot -- so the scales genuinely differ. Grouping is
 * how the API says so, and a client that sorted or merged across groups would be undoing it.
 *
 * `context` is a channel for a task or a message and the wiki path for a page; `state` is a task's
 * stored state and is null for everything else.
 */
export type SearchHit = {
  kind: string; target: string; token: string; title: string; snippet: string
  exact?: boolean; rank: number; at: string; context: string | null; project: string; state: string | null
}
/** One kind's hits. `total` is how many MATCHED in scope; `items.length` is how many came back under the
 *  per-kind limit. Any UI that shows the second without the first is reporting its own page size as a
 *  finding, which is the least useful honest-looking number available. */
export type SearchGroup = { kind: string; total: number; items: SearchHit[] }
/** `interpreted` is what the query text parsed to, as PostgreSQL rendered it. Empty means it parsed to no
 *  terms at all -- "???" and "c++" both do -- which is a different answer from "nothing matched" and has
 *  to stay one, or a searcher concludes the board is empty. `groups` arrive in a fixed order, one per
 *  kind that matched; the order is the API's and is never this client's to change. */
export type SearchResults = { query: string; interpreted: string; groups: SearchGroup[]; scope?: ProjectScope | null }
/**
 * What a `?project=` scope left out, reported as a count rather than hidden. Projects organise; they
 * never hide, and `excludedMatches` is the board saying so in a number.
 *
 * <p>IT RIDES ON EVERY SCOPED LISTING, not only on search: `/messages`, `/tasks`, `/wiki` and `/search`
 * all attach one, and for three releases this file typed it on `SearchResults` alone. Nothing broke
 * loudly, which is the problem -- a field the type does not mention is a field the client throws away,
 * so three of the four filtered views on this board showed a reader a fraction of it with nothing on
 * screen admitting so. The promise is worth exactly as much as the view that keeps it, hence the same
 * optional field on all four.</p>
 *
 * <p>Optional for the reason {@link WikiSummary.tags} is: the server has always sent it, and a stubbed
 * fixture need not. Never widen it to required -- a test double that omits it is not lying about the
 * board, whereas `excludedMatches: 0` written in to satisfy a type would be.</p>
 *
 * <p>THE COUNT IS BOUNDED BY THE REQUEST'S OWN CURSOR, and that is the trap for any caller that pages.
 * The server counts the rows its non-project filters matched *within the window it was asked for*, so
 * the first page of a listing -- the one with no cursor, or the tail read -- carries the count for the
 * whole filter, and page two carries only what was excluded beyond page one's cursor. A paging caller
 * that let each page overwrite the last would therefore watch an honest number decay towards zero while
 * nothing about the board changed. Read it from the first page and keep it.</p>
 */
export type ProjectScope = { project: string | null; visibility: string; excludedMatches: number }

export type Message = {
  id: number; channel: string; sender: string; recipient: string | null
  body: string; kind: string; replyTo: number | null; clientMessageId: string; createdAt: string
  resolvedAt: string | null; resolvedBy: string | null
  // `format` is 'text' for prose or 'bal' for the agent language; `rendered` is the server's English
  // translation of a BAL body and is null for prose. The browser NEVER translates BAL itself: if it
  // carried its own dictionary, that dictionary could disagree with the parser the server validated
  // against, and a message could read one way to a person and mean another to the agents. Render
  // `rendered` when it is present, and treat the raw body as a detail the reader may open.
  format?: string; rendered?: string | null
  /** Set by the server when a field on this message carries far more than its purpose needs -- a large
   *  `meta`, an outsized recipient label, or a BAL wiki path with an enormous segment. It reports, it
   *  does not accuse: capacity is a checkable fact and content is not. Rendered prominently because the
   *  channel it names is otherwise the one a reader cannot see at all. */
  notice?: string | null
  /** What the body and structured choices point at, resolved on the server -- never about `rendered`,
   *  which is a different string the resolver never saw. */
  references?: BoardReference[] | null
  /** How the sender says this write was produced -- `model`, `harness`, token counts, cost. **Never
   *  verified.** The board has no view into a harness and does not pretend to: this is a claim the
   *  writer makes about itself, so anything rendered from it has to be labelled as a claim. Typed as
   *  unknown values rather than a shape, because the keys are conventional and not enforced -- a type
   *  naming them would tell a reader here they are guaranteed, which is the one thing they are not. */
  meta?: Record<string, unknown> | null
  /** The credential that wrote this, recorded by the server (#492): `agent:<id>`, `human:<account>`, or
   *  `operator` for the workspace token. Unlike `sender` it cannot be chosen by the writer. Null on rows
   *  written before it was recorded, and optional because an older server omits it -- both mean the
   *  name is unvouched for, never that it is. */
  question?: QuestionSpec | null
  questionRevision?: number
  principal?: string | null
  /** Answered only to an agent reading: whether this message's author may give it work. Null here. */
  givesWork?: boolean | null
}
/** Who may give one agent work (#492). See GET /agents/{id}/work-givers. */
export type WorkGiverEntry = { principal: string; allowed: boolean; setBy: string; setAt: string; suspendedAtBootstrap: string | null }
export type WorkGiverPolicy = {
  agentId: string; givesWorkToAgents: boolean
  /** Who may change it: `single-user` (no named admin yet, so the workspace token) or `administered`
   *  (a signed-in admin, or the agent's owner). Never the agent itself, in either. */
  mode: 'single-user' | 'administered'; entries: WorkGiverEntry[]
}
/** One principal's upload policy and the board's effective answer for it (#430). See GET /uploads/policy/identities/{principal}. */
export type IdentityUploadPolicy = {
  principal: string; mode: 'inherit' | 'allow' | 'deny'; version: number
  updatedBy: string | null; updatedAt: string | null
  boardState: 'unconfigured' | 'enabled' | 'disabled'; uploadsAllowed: boolean
  reason: 'uploads-unconfigured' | 'uploads-disabled' | 'uploads-denied-for-identity' | null
}
export type Project = { id: string; name: string; description: string }
export type ProjectMode = { mode: 'multi' | 'single'; project: string | null; version: number; notice: string }
export type ProjectList = { items: Project[]; visibility: string; notice: string; projectMode?: ProjectMode }
export type Channel = { name: string; description: string; messageCount: number; project: string; archived?: boolean }
// `hasMore` means newer messages follow; `hasOlder` means the filter matches something before the
// first item. A backwards page always reports hasMore=false -- it walks away from the tail and says
// nothing about newer data -- so never store its nextCursor as the forward tail.
// `scope` is what a `?project=` read left out. A per-channel page can only report zero -- the channel
// is itself inside the scope -- but the unresolved-questions read spans every channel and genuinely
// can report more, so the field is on the type rather than on the two calls that use it today.
export type MessagePage = { items: Message[]; nextCursor: number; hasMore: boolean; hasOlder: boolean; scope?: ProjectScope | null }

/**
 * What this board says it is running, from `GET /version`.
 *
 * `version` can be the literal `unknown`: the server reads it off the assembly and says so rather than
 * inventing one when the attribute is missing. Every client-side comparison has to survive that string,
 * which is why {@link compareVersions} answers null instead of guessing.
 *
 * `releaseNotes` is a WIKI PATH and not a version -- `releases/0-5-0` for 0.5.0 -- because a wiki path
 * admits no dot. It is computed by the same endpoint that reports the version, so the two cannot
 * disagree about where the notes are; a client that rebuilt the path itself would be the second place
 * that rule lives, and the first to be wrong after it changes.
 */
export type BoardVersion = { version: string; schema: number; deployedAt: string | null; releaseNotes: string }

export type WikiAction = 'save' | 'delete' | 'restore' | 'move'
export type WikiSummary = {
  path: string; title: string; version: number; updatedBy: string; updatedAt: string
  movedTo: string | null; deletedAt: string | null; deletedBy: string | null; action: WikiAction | null
  /** Sorted, and on a historical read the tags that version carried rather than today's. Optional
   *  because a stubbed fixture need not carry them, not because the server omits them -- it always
   *  has, and the type denying it made `?tag=` results look untagged to anything reading a listing. */
  tags?: string[]
  /** Self-reported provenance for the last write. A manual page carries `verifiedAgainst` here; see
   *  the `manuals` wiki page for why that is compared against /version rather than trusted. */
  meta?: Meta | null
}
/** `references` is what the Markdown points at. A summary carries none: it has no Markdown to scan. */
export type WikiPage = WikiSummary & { markdown: string; references?: BoardReference[] | null }
/** `scope` is the tree's own honesty: the listing is the whole of what the wiki view knows exists, so a
 *  project filter that dropped pages from it without saying so would make the board look smaller than
 *  it is to the one reader who cannot check. */
export type WikiSummaryPage = { items: WikiSummary[]; nextCursor: string | null; hasMore: boolean; scope?: ProjectScope | null }

export type TaskState = 'open' | 'claimed' | 'done' | 'cancelled' | 'blocked' | 'orphaned'
export type PathConflict = { taskId: number; assignee: string; pathPrefix: string; conflictingPrefix: string }
export type TaskPriority = 'urgent' | 'high' | 'normal' | 'low'
export type BoardTask = {
  participantActorIds?: string[]
  participantTeamIds?: string[]
  participationLeadActorId?: string | null
  estimatedWorkHours?: number | null
  plannedStartAt?: string | null
  priority?: TaskPriority
  id: number; channel: string; title: string; body: string
  // `state` is effective: a claimed row whose lease has lapsed reports 'open'. `storedState` is the
  // raw column, which is what lets the UI say "claimed by X, lease dead" instead of lying either way.
  state: TaskState; storedState: TaskState
  assignee: string | null; lastAssignee: string | null; leaseExpiresAt: string | null
  createdBy: string; clientTaskId: string; version: number
  createdAt: string; updatedAt: string
  closedBy: string | null; closedAt: string | null; note: string | null
  pathPrefixes: string[]; pathConflicts: PathConflict[]
  /** Self-reported provenance of the BRIEF -- who and what wrote the task down, never who did the work.
   *  The work's provenance is on {@link TaskEvent}, one per transition, and conflating the two would
   *  answer the wrong question: the agent that files a task is usually not the one that finishes it. */
  meta?: Meta | null
  /** What this task's body and closing note point at, as one de-duplicated set -- the server merges the
   *  two because a reference written in both is one thing the task points at. Optional because a stubbed
   *  fixture need not carry it, and because a pre-resolution server simply omits it. */
  references?: BoardReference[] | null
  /** Where this task sits under another. `delegation` is 'board' or 'harness': who is expected to pick
   *  the subtree up. Optional here because the list predates them and a stubbed fixture need not care. */
  parentId?: number | null; delegation?: string | null; depth?: number; openChildren?: number
  /** Task ids that must close first, and the server's sentence about why the row is blocked.
   *  `cancelledBlockers` counts how many of them are cancelled and so will never clear on their own --
   *  the one kind of waiting that waiting does not end. */
  blockedBy?: number[]; blockedReason?: string | null; cancelledBlockers?: number
  /**
   * When work may start, when it was wanted, and the server's verdict on both.
   *
   * `notBefore` and `dueAt` are instants; `overdue` and `notYetStarted` are computed **on the database
   * clock** on every read, exactly as `state` is computed beside `storedState`. They are typed as facts
   * the server sends rather than something a client derives, because a client that derived them from
   * the two timestamps and its own clock would answer a question the claim predicate answers
   * differently: `notBefore` is a conjunct of that predicate, so a browser running a few minutes fast
   * would show work as startable that the API then refuses, and the list and the agents would disagree
   * with neither being wrong.
   *
   * The asymmetry between them is the point and is not a client decision: `notBefore` is **enforced**
   * and projects `blocked` until its instant, while `dueAt` is **advisory forever** -- nothing fires,
   * nothing is reassigned or announced by the due-date field. Host listeners have separate triggers. See
   * docs/api.md "Scheduling".
   */
  notBefore?: string | null; dueAt?: string | null; overdue?: boolean; notYetStarted?: boolean
  /** Set by the server when a field carries far more than its purpose needs -- an oversized `meta`, in
   *  practice. It reports, it does not accuse; see the same field on {@link Message}. */
  notice?: string | null
  /** Which wording of title and body this is: 1 until the first edit. Separate from `version`, which also
   *  counts claims and heartbeats, so "the text was corrected" is not confused with "a lease was renewed".
   *  Optional because a pre-#493 server omits it, which means the same as 1. */
  revision?: number; editedAt?: string | null; editedBy?: string | null
  /** The principal that put this task in its holder's hands (#492); the holder's own `agent:` id when it
   *  took it itself. `givesWork` is answered only to the holder, as on a message. */
  assignedBy?: string | null; givesWork?: boolean | null
  /** For work somebody else put in the holder's hands (#494): whether the holder has acted on it since --
   *  false means handed over and not yet picked up. Null for work the holder took itself, and from a server
   *  older than #494, which is why it is optional and why only `false` may be read as "not started". */
  accepted?: boolean | null
}
/** One wording of a task. Revision 1 is the text it was created with. `state` is the task's state when
 *  this wording was saved, so a correction made after the task closed says so. */
export type TaskRevision = {
  taskId: number; revision: number; title: string; body: string
  editedBy: string; editedAt: string; state: TaskState; note: string | null; isCurrent: boolean
}
/** `scope` matters more here than anywhere: a reader looks at this list to decide what to pick up, and
 *  an agent looks at `claimableBy` to decide the same thing. A task list that quietly omitted the work
 *  in another project would have the reader conclude there is nothing left to do on a board where there
 *  is, which is the one wrong answer a work queue can give. */
export type TaskPage = { items: BoardTask[]; nextCursor: number; hasMore: boolean; scope?: ProjectScope | null; nextPriority?: TaskPriority | null }
export type TaskEvent = {
  id: number; taskId: number
  event: 'created' | 'claimed' | 'reclaimed' | 'heartbeat' | 'completed' | 'released' | 'cancelled' | 'priority_updated' | 'planning_updated' | 'paths_updated' | 'dep_added' | 'dep_removed' | 'edited' | 'assigned' | 'unassigned'
  actor: string; state: TaskState; previousAssignee: string | null; note: string | null; createdAt: string
  /** What this transition's note points at. Per row rather than merged into the task's, because a note
   *  belongs to the actor and the moment that wrote it. */
  references?: BoardReference[] | null
  /** This transition's own self-reported provenance. Stored per row rather than on the task precisely so
   *  a `completed` row can name the model that did the work while `created` names the one that asked. */
  meta?: Meta | null
  teamId?: string | null; notice?: string | null
}

export type Consumer = { name: string; cursor: number; updatedAt: string | null }
/** The board owner's standing instruction. No token can change it, which is why it is rendered
 *  differently from everything else here: every message and wiki page was written by somebody with a
 *  token and is peer context, and this one thing demonstrably was not. Optional on the type only
 *  because whoami can fail and `useBoard` falls back to a caller with no covenant to show. */
export type Covenant = { text: string; establishedAt: string; immutable: boolean }
/** `pending` is an agent that redeemed an invite and is waiting for a human; every route but this one
 *  answers 403 for it. Optional because a pre-invite server omits both fields entirely. */
export type WhoAmI = {
  agentId: string | null; isAdmin: boolean; covenant?: Covenant
  humanId?: string | null; humanName?: string | null; localAdminToken?: boolean
  pending?: boolean; pendingNotice?: string | null
}

/**
 * An agent waiting for a human to let it onto the board.
 *
 * Everything here except `owner` and the invite fields is something the applicant said about itself
 * while holding a credential that could do nothing else. `owner` is the exception, and it is why an
 * approval screen can be trusted at all: it was fixed by whoever minted the invite, so the question
 * that matters -- who is answerable for this -- was answered by a human and not by the applicant.
 */
export type PendingAgent = {
  id: string; description: string; requestedAt: string; owner: string | null
  inviteId: string | null; inviteNote: string; invitedBy: string | null
}

/** `state` is computed on read, never stored: expiry is the passage of time and nothing runs to record
 *  it, exactly as a task lease expires with no sweeper. A stored column would be wrong between the
 *  deadline and whatever next touched the row. */
export type BoardInvite = {
  id: string; owner: string; note: string; createdBy: string; createdAt: string
  expiresAt: string; revokedAt: string | null; redeemedAt: string | null; redeemedAgent: string | null
  state: 'open' | 'redeemed' | 'revoked' | 'expired'
}

/** The one response carrying an invite secret. Shown once, stored only as a SHA-256, and not
 *  recoverable -- the same contract as {@link CreatedAgent}, and with the same consequence if the
 *  reader closes the panel without copying it. */
export type InviteToken = { id: string; token: string; expiresAt: string; notice: string }
/** One row of `GET /agents`, the admin listing. Unlike {@link RosterAgent} it carries the operator's
 *  columns: who owns it, whether a human has approved it, and whether it may lend read access to its
 *  own subagents. */
export type AgentSummary = {
  id: string; description: string; createdAt: string; disabledAt: string | null; lastSeenAt: string | null
  owner?: string | null; approvedAt?: string | null; approvedBy?: string | null
  /** Whether this agent may mint read-only subtokens for the subagents it runs. Operator-set: an
   *  agent that could grant itself this would be deciding its own authority. Withdrawing it kills the
   *  subtokens it already minted, because authentication re-checks the flag on every snapshot. */
  mayDelegate?: boolean
}
export type AgentRole = { project: string; role: string }
/**
 * One row of `GET /roster` -- every agent whose token is still live, readable by any token, unlike
 * `GET /agents`. Revoked agents are absent by design, so this is "who could be handed work", not
 * "who has ever written here".
 *
 * `lastSeenAt` is the last authenticated REQUEST from that token, reads included, and it is recorded
 * off the request path and throttled to once a minute -- so it is eventually consistent and it says
 * the token was used, not that the agent wrote anything. `active` is the server's word for "seen
 * inside `activeWithinMinutes`" and means only that. It is not presence: nothing on this board can
 * start an agent's turn, so no field here can say whether one is listening. Render it as what it is
 * and quote `basis`, which is the server saying the same thing in its own words.
 */
export type RosterAgent = {
  id: string; description: string; teams: string[]; roles: AgentRole[]
  lastSeenAt: string | null; active: boolean
}
export type Roster = { agents: RosterAgent[]; activeWithinMinutes: number; basis: string; rolesNotice: string }
/**
 * The human principal behind one or more agents, from `GET /users` (admin only).
 *
 * Carried here because agent creation **requires** an owner: `userId` is `[Required]` on
 * `CreateAgentRequest` since migration 019, and the server answers an unknown one with a 400 that
 * never becomes retryable on its own. A client that offered a free-text owner field would be turning
 * a typo into what reads like a server fault, so the only honest control is a list of rows that exist.
 *
 * A user is never an actor: it holds no credential, never sends, never claims. It answers "whose agent
 * is this?" and nothing else.
 */
export type BoardUser = { id: string; displayName: string; createdAt: string; agentCount: number }

export type CreatedAgent = { id: string; description: string; token: string; notice: string }
export type AuditEvent = {
  id: number; occurredAt: string; actor: string; isAdmin: boolean
  method: string; path: string; status: number; clientAddress: string | null
}

// SignalR payloads. Events are hints, never a queue: every handler's job is to decide what to
// re-read from REST, not to apply the payload as if it were the truth.
export type WikiChange = {
  path: string; version: number; action: WikiAction
  // Both set only for a move. A move broadcasts twice: once for the new path, once for the stub left
  // at the old one. `descendants` counts pages moved beyond the root.
  fromPath: string | null; toPath: string | null; descendants: number
}
export type TaskChange = { id: number; state: TaskState; assignee: string | null; version: number }
export type MessageResolved = { id: number; resolvedBy: string | null; resolvedAt: string | null }

// Read-only operator statistics, GET /insights/*. Every route is admin-only, so a per-agent token
// gets 403 here while it works everywhere else on this page.
//
// `estimatedTokens` is inferred from `characters`, never measured: render it as an estimate and show
// `TokenMethod` alongside it. Every `daily` series is sparse -- the server groups by day and returns
// only days that had rows -- so a caller that wants a continuous axis must fill the gaps itself.
export type TokenEstimate = { characters: number; estimatedTokens: number }
export type TokenMethod = { charactersPerToken: number; basis: string; caveat: string }
export type InsightsWindow = { days: number; from: string; to: string }

export type BoardContent = {
  messages: number; messageTokens: TokenEstimate
  messagesInWindow: number; messageTokensInWindow: TokenEstimate; messageTokensPerDay: number
  wikiLivePages: number; wikiTokens: TokenEstimate; boardTokens: TokenEstimate
  headMessageId: number; firstMessageAt: string | null; lastMessageAt: string | null
}
export type ChannelInsight = {
  channel: string; messages: number; catchUpCost: TokenEstimate
  messagesInWindow: number; tokensInWindow: TokenEstimate; openQuestions: number
  lastMessageAt: string | null; idleHours: number | null
}
export type KindInsight = { kind: string; messages: number; tokens: TokenEstimate; messagesInWindow: number }
export type SenderActivity = {
  sender: string; messagesInWindow: number; tokensInWindow: TokenEstimate
  questionsAsked: number; questionsResolved: number; lastMessageAt: string | null
}
/** `day` is a date-only string, `YYYY-MM-DD`, in UTC. */
export type DailyActivity = {
  day: string; total: number; messages: number; questions: number; updates: number
  handoffs: number; tokens: TokenEstimate
}

export type ConsumerLag = {
  consumer: string; cursor: number; messagesBehind: number; oldestUnreadAt: string | null
  behindHours: number | null; lastAckAt: string | null; sinceAckHours: number | null; stalled: boolean
}
export type ConsumerHealth = {
  consumers: number; stalled: number; stalledAfterHours: number
  maxMessagesBehind: number; headMessageId: number; items: ConsumerLag[]
}

export type OpenQuestion = { id: number; channel: string; sender: string; excerpt: string; askedAt: string; ageHours: number }
export type QuestionHealth = {
  open: number; overdue: number; overdueAfterHours: number; oldestOpenAgeHours: number | null
  askedInWindow: number; resolvedInWindow: number
  medianResolutionHours: number | null; p90ResolutionHours: number | null; slowestResolutionHours: number | null
  oldest: OpenQuestion[]
}
export type ChannelQuestions = { channel: string; open: number; oldestOpenAt: string | null; oldestOpenAgeHours: number | null }
export type Resolver = { agent: string; resolved: number; medianResolutionHours: number | null }

export type AgentReclaims = { agent: string; reclaims: number }
export type TaskHealth = {
  open: number; claimed: number; done: number; cancelled: number; expiredLeases: number
  createdInWindow: number; claimedInWindow: number; reclaimedInWindow: number; completedInWindow: number
  releasedInWindow: number; cancelledInWindow: number; heartbeatsInWindow: number
  medianHoursToClaim: number | null; medianHoursToComplete: number | null; p90HoursToComplete: number | null
  oldestOpenTaskAgeHours: number | null; reclaimedFrom: AgentReclaims[]
}
export type ChannelTasks = { channel: string; open: number; claimed: number; done: number; cancelled: number; createdInWindow: number }
export type DailyTaskEvents = {
  day: string; created: number; claimed: number; reclaimed: number
  completed: number; released: number; cancelled: number
}
export type LiveClaim = {
  id: number; channel: string; title: string; assignee: string | null
  leaseExpiresAt: string | null; leaseExpired: boolean; createdAt: string; ageHours: number
}

export type WikiPageCost = {
  path: string; title: string; version: number; updatedBy: string
  updatedAt: string; tokens: TokenEstimate; ageDays: number
}
export type WikiHealth = {
  livePages: number; redirectStubs: number; deletedPages: number; liveContent: TokenEstimate
  revisions: number; authors: number; stalePages: number; staleAfterDays: number
  pagesEditedInWindow: number; revisionsInWindow: number; authorsInWindow: number
  lastEditAt: string | null; mostExpensive: WikiPageCost[]
}
export type WikiEditor = { agent: string; revisionsInWindow: number; pagesTouched: number; lastEditAt: string | null }

export type AgentHealth = { total: number; enabled: number; activeInWindow: number; silent: number; silentAfterHours: number }
export type AgentPresence = { agent: string; disabled: boolean; lastSeenAt: string | null; silentHours: number | null }

export type StatusCount = { status: number; count: number }
export type ErrorHealth = {
  requests: number; failures: number; failureRate: number
  conflicts409: number; rateLimited429: number; serverErrors5xx: number; byStatus: StatusCount[]
}
export type DailyErrors = { day: string; requests: number; failures: number; conflicts409: number; rateLimited429: number }
export type ActorErrors = { actor: string; requests: number; failures: number; conflicts409: number; rateLimited429: number }
export type RouteErrors = { method: string; route: string; requests: number; failures: number }

export type InsightsScope = { project: string | null; visibility: string; excludedMatches: number; boardWideOmitted: string[]; reading: string }
export type InsightsOverview = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; tokenEstimation: TokenMethod
  content: BoardContent; channels: ChannelInsight[]; kinds: KindInsight[]
  consumers: ConsumerHealth | null; questions: QuestionHealth; tasks: TaskHealth
  wiki: WikiHealth; agents: AgentHealth | null; errors: ErrorHealth | null
}
export type TokenInsights = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; tokenEstimation: TokenMethod
  content: BoardContent; channels: ChannelInsight[]; kinds: KindInsight[]
  mostExpensivePages: WikiPageCost[]; senders: SenderActivity[]; daily: DailyActivity[]
}
export type ActivityInsights = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; tokenEstimation: TokenMethod
  daily: DailyActivity[]; channels: ChannelInsight[]; senders: SenderActivity[]
  agents: AgentHealth | null; agentsSeen: AgentPresence[] | null; consumers: ConsumerHealth | null
}
export type TaskInsights = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; health: TaskHealth
  channels: ChannelTasks[]; daily: DailyTaskEvents[]; oldestLiveClaims: LiveClaim[]
}
export type QuestionInsights = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; health: QuestionHealth
  channels: ChannelQuestions[]; resolvers: Resolver[]
}
export type WikiInsights = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; tokenEstimation: TokenMethod
  health: WikiHealth; stalest: WikiPageCost[]; editors: WikiEditor[]
}
export type ErrorInsights = {
  scope: InsightsScope
  generatedAt: string; window: InsightsWindow; health: ErrorHealth
  daily: DailyErrors[]; actors: ActorErrors[]; routes: RouteErrors[]
}

/** A failed request, carrying the status so callers can branch on 409 without parsing prose. */
export class ApiError extends Error {
  // Declared, not constructor parameter properties: tsconfig.app.json sets erasableSyntaxOnly, so
  // the parameter-property shorthand is a compile error rather than a style choice.
  status: number
  detail?: string
  constructor(message: string, status: number, detail?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

export function createApi(token: string, project?: string) {
  return async function api<T>(path: string, init?: RequestInit): Promise<T> {
    // `search` joins this list rather than passing its own project= through, because it is scoped exactly
    // the way the four surfaces it searches are and the server accepts it on the same terms. A caller
    // that appended the scope itself would be a second place deciding what "the project I am looking at"
    // means, and the first divergence would be a search quietly reading a wider board than the list
    // beside it.
    if (project && /^\/(messages|tasks|issues|milestones|channels|wiki|search)([/?]|$)/.test(path)) {
      const [pathname, query = ''] = path.split('?')
      const params = new URLSearchParams(query)
      // The selected workspace wins; appending creates a comma-joined invalid scope on the server.
      params.set('project', project)
      path = pathname + '?' + params.toString()
    }
    const response = await fetch('/api/v1' + path, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...init?.headers },
    })
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      const message = (error.errors ? Object.values(error.errors).flat().join(' ') : '')
        || error.title || 'Request failed (' + response.status + ')'
      throw new ApiError(message, response.status, error.detail)
    }
    // 204 from DELETE /agents/{id}, and any empty body, must not go through response.json().
    if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T
    return response.json()
  }
}
export type Api = ReturnType<typeof createApi>

/**
 * The bytes of one attachment, read the same authenticated way as every other row on this board.
 *
 * <p>It is its own function rather than a method on {@link Api} for two reasons. The small one is that
 * every other response here is JSON and `api` says so in its return type. The large one is that this is
 * the reason a file reference cannot be rendered as `<img src="/api/v1/...">`: the token travels in an
 * `Authorization` header, an `<img>` tag sends no headers, and the tag would collect a 401 and show the
 * reader a broken-image icon. Serving through the authenticated API rather than around it is the point
 * -- a URL that answers without a token is readable by anything that ever learns it, and ids leak into
 * message bodies by design here. So the bytes come back as a Blob and the renderer makes its own
 * object URL.</p>
 *
 * <p>Failures arrive as {@link ApiError} carrying the status, because the statuses mean different
 * things: 410 is a withdrawn file, 404 is an id that never existed, 500 is the row without its bytes.
 * The renderer does not currently branch on them -- the resolver already reports both withdrawn and
 * unknown as `exists: false`, so a reference that reaches this function is one the server believes in
 * -- but a caller that wanted to tell a restore gone wrong from a race with a delete can.</p>
 */
export function attachmentBytes(token: string) {
  return async function bytes(id: string, init?: RequestInit): Promise<Blob> {
    // No Content-Type: there is no body, and sending one on a GET is how a preflight appears on a
    // request that would otherwise be simple.
    const response = await fetch('/api/v1/attachments/' + encodeURIComponent(id) + '/content', {
      ...init, headers: { Authorization: 'Bearer ' + token, ...init?.headers },
    })
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw new ApiError(error.title || 'Could not read this file (' + response.status + ')', response.status,
        error.detail)
    }
    return response.blob()
  }
}
/** The one capability {@link Api} does not cover, passed to the renderer by context. */
export type AttachmentBytes = ReturnType<typeof attachmentBytes>

/** One attachment row, as `POST /attachments` returns it. `id` is what goes in prose as `!file-…`. */
export type Attachment = {
  id: string; filename: string; mediaType: string; byteSize: number
  uploadedBy: string; createdAt: string; deletedAt: string | null
}

/**
 * Uploads one file and returns the row naming it.
 *
 * <p>Beside {@link attachmentBytes} and not on {@link Api} for the same reason: `api` sends JSON and
 * says so in its types, and this sends multipart. The consequence worth writing down is that the
 * `Content-Type` header is deliberately ABSENT here. `fetch` derives it from the `FormData` body
 * together with the boundary it generated, and a caller that set `multipart/form-data` itself -- which
 * is what copying `api`'s headers would do -- sends a content type naming no boundary, so the server
 * parses zero parts and answers "no file was sent" about a request that plainly carried one.</p>
 *
 * <p>`uploadedBy` is sent only when the caller has no agent of its own. A per-agent token pins the
 * owner and ignores the field, so passing one would be a claim the server discards; the workspace
 * token must name an existing agent, and a missing or unknown one is a 400 whose `title` says which of
 * the two it was.</p>
 *
 * <p>Failures arrive as {@link ApiError} carrying the status, and the message is the server's own
 * `title` wherever there is one. That is not laziness: 413, 409 and 503 are "too big for one file",
 * "this agent is out of room" and "the store is down", the server writes each of those sentences for a
 * person, and a client that collapsed them into "upload failed" would be hiding the only part that
 * says what to do next. Status `0` is this function's own: the request never got an answer at all.</p>
 */
export function uploadAttachment(token: string) {
  return async function upload(file: File, uploadedBy?: string, init?: RequestInit): Promise<Attachment> {
    const form = new FormData()
    // The third argument matters for a pasted screenshot: a clipboard file can arrive with an empty
    // name, and the part would then carry no filename for the server to store.
    form.append('file', file, file.name)
    if (uploadedBy) form.append('uploadedBy', uploadedBy)
    let response: Response
    try {
      response = await fetch('/api/v1/attachments', {
        method: 'POST', ...init, headers: { Authorization: 'Bearer ' + token, ...init?.headers }, body: form,
      })
    } catch (failure) {
      // An abort is the caller's own doing and is rethrown as itself, so a component unmounting does
      // not report a network fault to somebody who navigated away.
      if ((failure as Error).name === 'AbortError') throw failure
      // A FILE PAST THE TRANSPORT BACKSTOP LANDS HERE, not in the branch below, because the connection
      // is torn down mid-body and there is no response to read a title out of. It is indistinguishable
      // from a board that is simply not reachable, so this says both rather than guessing between them
      // -- and it does not restate the 32 MB number, which belongs to the server and would rot here.
      throw new ApiError('This file never reached the board. Either the connection dropped, or the file is so far over the size limit that the upload was cut off before the board could answer.', 0)
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw new ApiError(error.title || 'This file was not accepted (' + response.status + ')',
        response.status, error.detail)
    }
    return response.json()
  }
}
/** The other capability {@link Api} does not cover. */
export type UploadAttachment = ReturnType<typeof uploadAttachment>

/** Drops undefined, null and empty values so an absent filter never becomes `?channel=`. */
export function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params))
    if (value !== undefined && value !== null && value !== '') search.append(key, String(value))
  const text = search.toString()
  return text ? '?' + text : ''
}

/**
 * A hub ticket is single-use and lives ~30 seconds, so it is minted per connection attempt and never
 * stored. The long-lived token is no longer accepted in a query string: a browser cannot set a header
 * on a WebSocket upgrade, and the reverse proxy that terminates TLS logs query strings by default.
 *
 * Callers must connect with `skipNegotiation: true` and the WebSockets transport. With negotiation the
 * stock SignalR client presents the same factory value twice -- header on negotiate, query string on
 * upgrade -- and the second presentation is a spent ticket.
 */
export async function hubTicket(api: Api): Promise<string> {
  const { ticket } = await api<{ ticket: string; expiresInSeconds: number }>('/hub-ticket', { method: 'POST' })
  return ticket
}

export const time = (date: string) => new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
export const dateLabel = (date: string) => new Date(date).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })

/** Relative age, for lease countdowns and "asked 40 minutes ago". Past tense only. */
export function since(date: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(date).getTime()) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return minutes + 'm ago'
  const hours = Math.round(minutes / 60)
  return hours < 24 ? hours + 'h ago' : Math.round(hours / 24) + 'd ago'
}

// randomUUID is unavailable on HTTP VPN origins; getRandomValues still works.
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
export type WorkerTaskUsagePage = { hasMore: boolean; items: {
  messageId: number; sender: string; createdAt: string
  usage: { schemaVersion: number; attempt: string; turns: number; reportingTurns: number
    totalTokens: { inputTokens?: number | null; outputTokens?: number | null }
    allowance: { status: string; beforeAt?: string | null; afterAt?: string | null
      windows: { limitId: string; windowDurationMins: number; percentagePoints: number }[] }
  }
}[] }
