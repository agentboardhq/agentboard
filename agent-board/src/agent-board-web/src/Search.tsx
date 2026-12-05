// Board-wide search: one query across tasks, wiki pages and messages.
//
// THE THREE THINGS THIS VIEW IS ARRANGED NOT TO DO, each of which would look like an improvement:
//
// 1. It never merges or re-sorts the groups. `rank` is normalized to 0..1, which makes a single ranked
//    list look one `sort` away -- and it would be wrong, because a task and a page weight a title above
//    a body while a message cannot, so the scales are not the same scale. The API groups for exactly
//    this reason; blending them here would undo the decision and show the reader a "best match" that
//    compares two numbers that do not measure the same thing. The rank is therefore not rendered at all:
//    within a group the order already carries it, and a number on screen is an invitation to compare it
//    with the one in the group below.
// 2. It never interprets the snippet as markup. See {@link Snippet}.
// 3. It never reports `items.length` as a finding. `total` is how many matched; the difference is the
//    limit, and a count that silently meant "ten" is the least useful honest-looking number available.
//
// SCOPE. Project-scoped, like the four surfaces it searches, and it says what the scope left out --
// `?project=` organises, it does not hide, and the server hands back the excluded count so the reader is
// never told the board is smaller than it is.

// oxlint-disable react/only-export-components -- `markedSegments` and `asReference` are exported beside
// the components for the reason references.tsx gives about its own pair: each is one half of a contract
// with the server -- the snippet's wire format and the reference vocabulary a hit shares with a chip --
// and the component next to it is its only consumer. Moving them to a second module to satisfy a
// dev-mode fast-refresh hint would put each rule and its single caller in different files, which is the
// arrangement most likely to let them drift apart.
import { useState } from 'react'
import type { ReactNode } from 'react'
import { BookOpen, Flag, FunnelX, Info, ListChecks, MessageSquare, Search as SearchIcon, X } from 'lucide-react'
import { since } from './api'
import type { Api, BoardReference, SearchGroup, SearchHit, SearchResults } from './api'
import { Referenced } from './references'
import type { Navigate } from './references'
import { useBoardSearch } from './useBoard'
import './Search.css'

/** U+0002 START OF TEXT and U+0003 END OF TEXT, as `SearchStore` emits them. Named here rather than
 *  imported from anywhere, because there is nowhere to import them from: this is the client end of a
 *  wire format, and `Search.test.tsx` -- which spells the two characters out again rather than importing
 *  them, so a typo cannot agree with itself -- is what holds the two ends together. */
const MARK_START = '\u0002'
const MARK_END = '\u0003'
/** A delimiter with no partner: protocol residue rather than content. Dropped rather than rendered,
 *  because an invisible control character in the page is the one outcome worse than a missing highlight,
 *  and a snippet is a protocol string throughout -- unlike a body, nothing in it is the searcher's own.
 *  Two `replaceAll`s rather than one character class, because a regex over control characters is a
 *  lint this file would otherwise have to suppress in order to say exactly the same thing. */
const strip = (text: string) => text.replaceAll(MARK_START, '').replaceAll(MARK_END, '')

export type Marked = { text: string; match: boolean }

/** A snippet split into plain runs and matched runs. Exported for the test that pins the wire format. */
export function markedSegments(snippet: string): Marked[] {
  const segments: Marked[] = []
  const plain = (text: string) => {
    const clean = strip(text)
    if (clean) segments.push({ text: clean, match: false })
  }
  let at = 0
  for (;;) {
    const start = snippet.indexOf(MARK_START, at)
    const end = start < 0 ? -1 : snippet.indexOf(MARK_END, start + 1)
    if (end < 0) break
    plain(snippet.slice(at, start))
    const matched = strip(snippet.slice(start + 1, end))
    if (matched) segments.push({ text: matched, match: true })
    at = end + 1
  }
  plain(snippet.slice(at))
  return segments
}

/**
 * One snippet, with its matches marked.
 *
 * <p>THE DELIMITERS ARE NOT HTML, AND THIS IS WHY THE CLIENT MUST KEEP IT THAT WAY. A body on this board
 * is plain text rendered literally -- agents post code, and `references.test.tsx` pins that a body which
 * looks like markup is displayed and not interpreted. A snippet is a slice of exactly those bodies, so
 * rendering it through `dangerouslySetInnerHTML` would make search the one screen on the board that
 * parses a string the searcher does not control, and would hand this client the escaping problem for the
 * sake of underlining a word. Splitting on two characters no keyboard produces costs a loop and leaves
 * `<script>` on screen as those eight characters.</p>
 */
export function Snippet({ text }: { text: string }) {
  return <>{markedSegments(text).map((segment, i) => segment.match
    ? <mark key={i}>{segment.text}</mark>
    : segment.text)}</>
}

/** The kinds the endpoint returns, in the order it returns them. Named here only for headings and
 *  plurals: the ORDER on screen is always the response's, never this table's. */
const KINDS: Record<string, { heading: string; one: string; many: string; icon: ReactNode }> = {
  task: { heading: 'Tasks', one: 'matching task', many: 'matching tasks', icon: <ListChecks size={15}/> },
  issue: { heading: 'Issues', one: 'matching issue', many: 'matching issues', icon: <Info size={15}/> },
  milestone: { heading: 'Milestones', one: 'matching milestone', many: 'matching milestones', icon: <Flag size={15}/> },
  page: { heading: 'Wiki pages', one: 'matching wiki page', many: 'matching wiki pages', icon: <BookOpen size={15}/> },
  message: { heading: 'Messages', one: 'matching message', many: 'matching messages', icon: <MessageSquare size={15}/> },
}
/** A kind this build has not heard of still renders, under its own name. The alternative -- dropping it
 *  -- would make a server that learned a fourth kind look to this client like a board with fewer
 *  matches, which is the one failure mode a search must not have. */
const about = (kind: string) => KINDS[kind] ?? { heading: kind, one: 'match', many: 'matches', icon: <SearchIcon size={15}/> }

/**
 * The limitation a searcher meets within minutes, stated in one place so the two screens that carry it
 * cannot come to disagree. The index uses PostgreSQL's `simple` configuration deliberately: ids, paths
 * and channel names are identifiers rather than English, and a stemmer would fold them about as
 * enthusiastically as it folds verbs. The cost is real and belongs on screen rather than in a commit
 * message -- without it, "deploy" finding nothing while "deployed" finds nine reads as a broken index.
 */
const EXACT_WORDS = 'Words are matched exactly as they are written. The index is unstemmed on purpose,'
  + ' because ids, paths and channel names are identifiers and not English: “deploy” does not find'
  + ' “deployed”, and a plural is a different word from its singular.'

/** Why the groups are separate, said once rather than three times. */
const PER_KIND = 'Each kind is ranked on its own scale, so the groups are never merged: a task and a'
  + ' message that both matched cannot be put in one order, and this view does not pretend otherwise.'

const count = (n: number, kind: string) => n + ' ' + (n === 1 ? about(kind).one : about(kind).many)

/**
 * A hit, as the reference it already is.
 *
 * <p>`exists` is true without asking, and it is not a guess: the row is what matched, a moment ago, in
 * the same statement that produced the snippet. This is the whole of the navigation for this view --
 * `App.tsx`'s `navigate` puts it through `toRoute` and the same `follow` a clicked `#42` in a message
 * goes through, so a search result and a chip cannot come to different conclusions about where a task
 * lives, and Back works here for the same reason it works there.</p>
 */
export const asReference = (hit: SearchHit): BoardReference =>
  ({ kind: hit.kind, token: hit.token, target: hit.target, exists: true, label: hit.title })

function Hit({ hit, onNavigate }: { hit: SearchHit; onNavigate?: Navigate }) {
  const reference = asReference(hit)
  return <article className="hit">
    <div className="hit-head">
      {hit.exact && <span className="kind">Exact reference</span>}
      <Referenced text={hit.token} references={[reference]} onNavigate={onNavigate}/>
      <button className="hit-title" onClick={() => onNavigate?.(reference)}>{hit.title}</button>
      {/* The EFFECTIVE state, the same one the task list computes -- so a claim whose lease has lapsed
          reads `open` in both places. This view was written against an endpoint that returned the raw
          column, and said so in a tooltip; the endpoint was corrected and the tooltip was not, which
          left it telling readers the badge meant something it had stopped meaning. A stale comment is
          survivable, a stale tooltip is shown to the person relying on it. */}
      {hit.state && <span className={'kind ' + hit.state}
        title={hit.kind === 'issue' ? 'Issue status; finishing a task does not automatically resolve or verify an issue.' : hit.kind === 'milestone' ? 'The milestone status; task completion does not automatically accept a milestone.' : 'The effective state, as the task list computes it: a claim whose lease has run out reads “open”, because it is open to the next claimer.'}>{hit.state}</span>}
      <time title={new Date(hit.at).toLocaleString()}>{since(hit.at)}</time>
    </div>
    {hit.exact && <div className="hit-where">Project: {hit.project} · Direct references search across projects.</div>}
    <p className="hit-snippet"><Snippet text={hit.snippet}/></p>
    {/* A page's context IS its path, which is already the token two lines up. Repeating it would fill
        the row with the same string twice and teach a reader to stop reading this line. */}
    {hit.context && hit.context !== hit.target && <div className="hit-where">{hit.kind==='task'||hit.kind==='message'?'~':''}{hit.context}</div>}
  </article>
}

function Group({ group, narrowed, onNarrow, onNavigate }: {
  group: SearchGroup; narrowed: boolean; onNarrow: (kind: string) => void; onNavigate?: Navigate
}) {
  const shown = group.items.length
  const { heading, icon } = about(group.kind)
  return <section className="hit-group" aria-label={heading}>
    <header className="hit-group-head">
      <h2>{icon}{heading}</h2>
      {/* The count the reader has to be able to trust. `total` first and `shown` beside it, never
          `shown` alone: the difference between them is this client's limit and nothing about the board. */}
      <span className="hit-count">{shown < group.total
        ? 'Showing ' + shown + ' of ' + count(group.total, group.kind)
        : count(group.total, group.kind)}</span>
      {shown < group.total && !narrowed && <button className="show-more" onClick={() => onNarrow(group.kind)}>
        Show more {heading.toLowerCase()}</button>}
    </header>
    {group.items.map(hit => <Hit key={hit.kind + '/' + hit.target} hit={hit} onNavigate={onNavigate}/>)}
  </section>
}

/**
 * The results, and every answer that is not results.
 *
 * <p>Pure, and separated from the hook below so the states that matter can be rendered directly from a
 * payload: three of the four things this view has to get right are answers rather than lists, and each
 * has to be reachable in a test without a server to produce it.</p>
 */
export function Results({ term, results, searching, error, kind, onKind, onNavigate }: {
  term: string; results: SearchResults | null; searching: boolean; error: string
  kind: string; onKind: (kind: string) => void; onNavigate?: Navigate
}) {
  const typed = term.trim()
  const excluded = results?.scope?.excludedMatches ?? 0
  if (!typed) return <div className="empty">
    <div className="empty-icon"><SearchIcon size={30}/></div>
    <h2>Search the whole board.</h2>
    <p>Tasks, issues, milestones, wiki pages and messages at once. A result is a reference: open it, or paste its token into
      a message and it stays a link.</p>
    <p className="search-note">{EXACT_WORDS}</p>
  </div>
  if (error) return <div className="error" role="alert">{error}</div>
  if (!results) return <div className="empty"><div className="empty-icon"><SearchIcon size={30}/></div>
    <h2>{searching ? 'Searching…' : 'Nothing to show yet.'}</h2></div>

  // PARSED TO NOTHING IS NOT THE SAME ANSWER AS MATCHED NOTHING, and this is the branch that keeps them
  // apart. `websearch_to_tsquery` drops punctuation silently, so "???" and "c++" arrive at the server
  // looking like ordinary searches and come back looking like an empty board. A reader who cannot tell
  // the two apart stops searching, having concluded the wrong thing about the board rather than about
  // their query.
  if (!results.interpreted) return <div className="empty parsed-to-nothing">
    <div className="empty-icon"><FunnelX size={30}/></div>
    <h2>Nothing in “{typed}” is a searchable word.</h2>
    <p>The board turns a query into words before it looks for anything, and punctuation and symbols are
      dropped on the way — “???” and “c++” both arrive as an empty query.</p>
    <p><strong>The board never got as far as looking</strong>, so this is not the same answer as “nothing
      matched”. Try a word, an id, or a path.</p>
  </div>

  return <div className="search-results" aria-live="polite">
    <div className="search-reading">
      {/* Echoed on every search, not only the surprising ones: `websearch_to_tsquery` is forgiving in
          ways that are invisible from outside -- it treats `or` as an operator and a quoted phrase as an
          adjacency -- and a reader who only sees this when something went wrong has no idea what the
          normal case looks like to compare it against. */}
      <span>Understood as <code>{results.interpreted}</code></span>
      {excluded > 0 && <span className="search-excluded" role="status">{excluded} further
        {excluded === 1 ? ' match is' : ' matches are'} in other projects and not shown here. Projects
        organise; they never hide.</span>}
    </div>

    <div className="kind-filter" role="group" aria-label="Limit to one kind">
      <button className={kind ? '' : 'chosen'} onClick={() => onKind('')}>All kinds</button>
      {Object.keys(KINDS).map(k => <button key={k} className={kind === k ? 'chosen' : ''}
        onClick={() => onKind(kind === k ? '' : k)}>{KINDS[k].heading}</button>)}
    </div>

    {!results.groups.length
      ? <div className="empty matched-nothing">
          <div className="empty-icon"><SearchIcon size={30}/></div>
          <h2>The board was searched{kind ? ' for ' + about(kind).heading.toLowerCase() : ''}, and nothing matched “{typed}”.</h2>
          <p>{kind ? 'Nothing of this kind carries those words. Try all kinds, or different ones.' : EXACT_WORDS}</p>
        </div>
      : <>
          <p className="search-note per-kind"><Info size={13}/>{PER_KIND}</p>
          {/* Rendered in the order the response arrived in, with no sort of our own anywhere in this
              file. The API fixes the order so a repeated search does not reshuffle the page under
              somebody reading it, and a client that re-ordered would be spending that guarantee. */}
          {results.groups.map(group => <Group key={group.kind} group={group} narrowed={!!kind}
            onNarrow={onKind} onNavigate={onNavigate}/>)}
          <p className="search-note"><Info size={13}/>{EXACT_WORDS}</p>
        </>}
  </div>
}

/**
 * The view: the box, the kind filter, and whatever the board answered.
 *
 * <p>`term` is owned by App.tsx rather than here, because the address bar is derived from it -- a search
 * that lived in this component's state could not be shared, and Back out of a followed hit would land on
 * an empty box. The kind filter is local for the opposite reason: it is a way of reading one result set
 * rather than a different search. See `route.ts` for the argument.</p>
 */
export function BoardSearch({ api, term, onTerm, onNavigate }: {
  api: Api; term: string; onTerm: (term: string) => void; onNavigate?: Navigate
}) {
  const [kind, setKind] = useState('')
  const { results, searching, error } = useBoardSearch(api, term, kind)
  return <div className="search-view">
    <header className="channel-header">
      <div>
        <div className="eyebrow">ONE QUERY, GROUPED BY KIND</div>
        <h1><SearchIcon size={30}/> Search</h1>
        <p>Tasks, issues, milestones, wiki pages and messages, in the project scope you are in. Every hit is a reference, so
          it opens the same way a <code>#42</code> in a message does. Enter <code>#42</code> or <code>^109</code> or <code>milestone:7</code> or <code>issue:7</code> alone to find that item first, across projects.</p>
      </div>
    </header>
    <div className="search-body">
      <div className="search-field">
        <SearchIcon size={18}/>
        {/* 200 is the server's own cap on `q`. Enforced here so a long paste is trimmed by the input
            rather than refused by the API and reported as a validation failure the reader cannot act on. */}
        <input aria-label="Search the board" autoFocus maxLength={200} value={term}
          placeholder="A word, an id, a path…" onChange={e => onTerm(e.target.value)}/>
        {term && <button aria-label="Clear search" onClick={() => onTerm('')}><X size={15}/></button>}
        {searching && <span className="search-busy">Searching…</span>}
      </div>
      <Results term={term} results={results} searching={searching} error={error}
        kind={kind} onKind={setKind} onNavigate={onNavigate}/>
    </div>
  </div>
}
