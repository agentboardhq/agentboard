// Turns the board's reference vocabulary -- #42, ^109, @agent-three, &demo-project, ~engineering,
// /projects/orion/brief -- into something a reader can follow, using only what the server already
// decided.
//
// The server owns the vocabulary, and this file is deliberately unable to disagree with it about what
// a reference IS. It never asks "does this look like a reference"; it only asks "where in this exact
// string does this exact token the server handed me occur as a whole word". Every judgement below can
// therefore only ever REMOVE a link, never invent one -- which is the safe direction, because a miss
// costs a reader one extra step and a wrong link costs them their trust in all of them.
//
// See AgentBoard.Api/Language/References.cs for what does not count and why: fenced code, inline
// spans, dev@example.org, #42adff, ~5.8k, and any /path naming no page.

// oxlint-disable react/only-export-components -- splitReferences and linkifyChildren are exported
// beside the components because they are the same decision expressed twice: one returns the segments,
// the other returns them already rendered, and both depend on the token-matching rules directly above
// them. Splitting them into a second module to satisfy a dev-mode fast-refresh hint would put the rule
// and its two consumers in different files, which is the arrangement most likely to let them drift.
import { createContext, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { FileImage, ImageOff, TriangleAlert } from 'lucide-react'
import { ApiError, type Api, type AttachmentBytes, type BoardReference, type BoardTask } from './api'
import './references.css'
import { ReferencePreview } from './ReferencePreview'

/**
 * What a click on a reference should do. The kinds this app has nowhere to send a reader -- `team`,
 * which has no view here -- are filtered out before this is called, so a handler never has to ask
 * whether it can honour what it was given.
 */
export type Navigate = (reference: BoardReference) => void

/** The kinds this client can actually show. See {@link Chip} for what the remaining one renders as.
 *  `agent` joined this set when the agent overview landed: it was inert only because there was nowhere
 *  to send a reader, which is a fact about this app and stopped being true. */
const REACHABLE = new Set(['issue', 'milestone', 'task', 'message', 'channel', 'page', 'agent'])

// Everything below mirrors TextReferences.Scanner character for character. It is copied rather than
// re-derived precisely because a client boundary rule of our own invention would disagree with the
// server silently -- the failure the whole design is arranged to avoid.
//
// The code alternative comes first for the same reason it does on the server: at any position the
// engine consumes a whole fenced block or span before it can consider a token inside it, so a `#42`
// quoted in shell is never linked. An unclosed fence swallows the rest of the text, which is what
// CommonMark does and what the scanner did when it produced this list.
const CODE = '```[\\s\\S]*?```|```[\\s\\S]*$|~~~[\\s\\S]*?~~~|~~~[\\s\\S]*$|``[\\s\\S]*?``|`[^`\\n]*`'
/** A reference starts a word: the text begins, or one of these precedes it. */
const OPENS = /[\s([{<"'*/]/
/** ...and ends one: no letter, digit, `_` or `-` may follow, and no `.` that is itself followed by one. */
const WORD = /[A-Za-z0-9_-]/
const ALNUM = /[A-Za-z0-9]/
/** Three kinds terminate on one character more, each earning its place: `@scope/package` is npm,
 *  `&amp;` is an entity, `~user/dir` is a home directory. A task does not, because real traffic here
 *  writes `Re #54/#55` and dropping the second id of a pair is a miss a reader would notice. */
const ALSO: Record<string, RegExp | undefined> = { agent: /\//, team: /[;/]/, channel: /\//, page: /\// }

const escape = (token: string) => token.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/** A run of plain text, or one occurrence of a reference. `reference` is absent for plain text. */
export type Segment = { text: string; reference?: BoardReference }

/**
 * Splits `text` into plain runs and reference occurrences.
 *
 * <p>This exists at all because `BoardReference` carries the token's spelling and no offsets -- the
 * API rejected offsets on the grounds that the list is deduplicated, so one offset would name one
 * occurrence arbitrarily. That is sound for the payload and it leaves the client to find the
 * occurrences itself, which is the one place a browser can still disagree with the server. Hence the
 * copied boundary rules above, and hence a plain `indexOf` was not good enough: a body holding both
 * `#42` and the colour `#42adff` would have linked the first three characters of the colour.</p>
 *
 * <p>Returns a single unsplit segment when there is nothing to do, so a body with no references is
 * provably the same string it was.</p>
 */
export function splitReferences(text: string, references?: readonly BoardReference[] | null): Segment[] {
  if (!text || !references?.length) return [{ text }]
  // Token to entry, longest first, so `/projects/orion/brief` is preferred over a `/projects/orion`
  // that also happens to be a page. A token determines its sigil and a sigil determines its kind, so
  // two entries can never claim the same spelling and the map can never lose one.
  const byToken = new Map(references.map(r => [r.token, r]))
  const tokens = [...byToken.keys()].sort((a, b) => b.length - a.length).map(escape)
  const scanner = new RegExp('(' + CODE + ')|(' + tokens.join('|') + ')', 'g')

  const segments: Segment[] = []
  let at = 0
  for (let found = scanner.exec(text); found; found = scanner.exec(text)) {
    // A code region is passed over as ordinary text; matching it is only how we skip past it.
    if (found[1] !== undefined) continue
    const token = found[2]
    const reference = byToken.get(token)
    if (!reference || !bounded(text, found.index, token, reference.kind)) continue
    if (found.index > at) segments.push({ text: text.slice(at, found.index) })
    segments.push({ text: token, reference })
    at = found.index + token.length
  }
  if (at < text.length) segments.push({ text: text.slice(at) })
  return segments
}

function bounded(text: string, at: number, token: string, kind: string): boolean {
  if (at > 0 && !OPENS.test(text[at - 1])) return false
  const after = text[at + token.length]
  if (after === undefined) return true
  if (WORD.test(after)) return false
  if (after === '.' && ALNUM.test(text[at + token.length + 1] ?? '')) return false
  return !ALSO[kind]?.test(after)
}

/** What the reference points at, for a title attribute. `label` is null when the target adds nothing. */
function describe(r: BoardReference): string {
  const noun = r.kind === 'page' ? 'wiki page' : r.kind
  if (!r.exists) return 'No ' + noun + ' ' + r.token + ' on this board — this reference points at nothing.'
  const what = noun[0].toUpperCase() + noun.slice(1) + ' ' + r.token
  return r.label ? what + ' — ' + r.label : what
}

/**
 * One reference, in one of three states a reader has to be able to tell apart at a glance.
 *
 * <p><b>Missing</b> is the one that matters. The resolver reports `exists: false` rather than refusing
 * the message, so a body can and does name things that are not there, and a link that goes nowhere is
 * worse than no link at all: it teaches people to stop trusting the ones that work. A missing
 * reference is therefore a span and not an anchor -- not clickable, not focusable, not in the tab
 * order -- in the warning colour and with the same triangle the wiki already uses for a path with no
 * page behind it.</p>
 *
 * <p><b>Inert</b> is a team: the board has the row, this client has no view of it. It renders as
 * resolved, carrying its description in the tooltip, and is not a link, because offering one would be a
 * promise this app cannot keep. It must not look missing, because it is not. An agent used to render
 * this way for exactly the same reason, and stopped when it got a view -- which is the point of keeping
 * the state instead of hard-coding the two kinds that happened to need it.</p>
 */
function PlainChip({ reference, onNavigate, state, showLabel = false }: { reference: BoardReference; onNavigate?: Navigate; state?: string; showLabel?: boolean }) {
  const title = describe(reference)
  const content = <>{reference.token}{showLabel && reference.label ? ' · ' + reference.label : ''}</>
  const className = 'reference' + (state === 'done' || state === 'cancelled' ? ' task-' + state : '')
  if (!reference.exists) return <span className="reference missing" title={title}>
    {reference.token}<TriangleAlert size={11}/></span>
  if (!onNavigate || !REACHABLE.has(reference.kind))
    return <span className={className + ' inert'} title={title}>{content}</span>
  // href is a fragment rather than "#" so the status bar says where this goes, and preventDefault
  // keeps the SPA from reloading itself -- the same shape the wiki's own internal links already take.
  return <a className={className} href={'#' + reference.kind + '/' + reference.target} title={title}
    onClick={e => { e.preventDefault(); onNavigate(reference) }}>{content}</a>
}

/** Linked IDs need their own reads: aggregate progress cannot establish any individual task's state.
 * Shared by structured task-link surfaces, with the same navigation and preview as prose references. */
export function LinkedTaskReference({ api, id, onNavigate }: { api: Api; id: number; onNavigate?: Navigate }) {
  const [result, setResult] = useState<{ api: Api; id: number; task?: BoardTask; missing?: boolean; failed?: boolean } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true, pending = false
    const abort = new AbortController()
    async function read() {
      if (pending) return
      pending = true
      try {
        const task = await api<BoardTask>('/tasks/' + id, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) })
        if (active) setResult({ api, id, task })
      } catch (error) {
        if (active) setResult({ api, id, ...(error instanceof ApiError && error.status === 404 ? { missing: true } : { failed: true }) })
      } finally { pending = false }
    }
    void read()
    // Polling also covers missed live events without opening another authenticated hub connection.
    const timer = setInterval(() => { void read() }, 15000)
    const focus = () => { void read() }
    window.addEventListener('focus', focus)
    return () => { active = false; abort.abort(); clearInterval(timer); window.removeEventListener('focus', focus) }
  }, [api, id, attempt])
  const current = result?.api === api && result.id === id ? result : null
  const reference: BoardReference = { kind: 'task', target: String(id), token: '#' + id, exists: !current?.missing, label: current?.task?.title ?? null }
  if (!current || current.failed) return <span className="linked-task-reference">#{id} · {current ? 'Task unavailable' : 'Loading task…'}{current && <button type="button" onClick={() => setAttempt(n => n + 1)}>Retry #{id}</button>}</span>
  return <span className="linked-task-reference"><ReferencePreview reference={reference} task={current.task}>
    <PlainChip reference={reference} onNavigate={onNavigate} state={current.task?.state} showLabel/>
  </ReferencePreview><span className="reference-task-state"> · {current.missing ? 'missing' : current.task?.state}</span></span>
}

/**
 * Where the bytes of an attachment come from, if this surface can get them at all.
 *
 * <p>A context for the reason {@link ReferencePreviewApi} is one: this renderer is called from six
 * surfaces that have no idea it might need a network read, and threading an authenticated fetcher
 * through all of them would scatter one decision -- what this reader is allowed to read -- across six
 * call sites. A surface that never provided one is a state and not a bug; see {@link FileBlock}.</p>
 */
export const AttachmentSource = createContext<AttachmentBytes | null>(null)

/** Loading, shown, or this browser could not get it. Withdrawn is not here: the server answers that one
 *  before a fetch is ever considered, and conflating the two is exactly what the block must not do. */
type Content = { status: 'loading' } | { status: 'shown'; url: string; image: boolean } | { status: 'failed'; why: string }

/**
 * A `!file-…` reference, which is the first thing in a body that is SHOWN rather than displayed.
 *
 * <p>That boundary is drawn as narrowly as it can be drawn: one kind, whose spelling the server chose
 * and whose target the server resolved, becomes a picture. No other character of a body changes
 * meaning, because a body is still plain text -- this is not Markdown arriving by the side door, and
 * nothing here parses anything.</p>
 *
 * <p><b>It is a block, and every other reference is not.</b> A chip is the size of its token because it
 * stands in for a noun in a sentence; an image the size of `!file-9c1a4b0e77d2` would be a thumbnail
 * nobody can read, and one that kept its natural size inline would set that line's height to 800px and
 * push the sentence apart. So the image takes its own line, exactly where the token sat: the words
 * before it stay above and the words after it stay below, in the order they were written. That keeps
 * "here is the render: !file-…, note the left margin" readable as one thought, which floating the image
 * out of the prose would not.</p>
 *
 * <p>It is a `<span>` set to `display:block` rather than a `<figure>` or a `<div>` because every surface
 * wraps a body in a `<p>` and flow content inside a paragraph is invalid HTML -- which the DOM tolerates
 * when React builds it and the parser does not, so it would come apart the first time any of this were
 * rendered to a string. Phrasing content that happens to be a block costs nothing and cannot.</p>
 */
function FileBlock({ reference }: { reference: BoardReference }) {
  const source = useContext(AttachmentSource)
  const [attempt, setAttempt] = useState(0)
  // What was fetched carries the read it belongs to, and loading is DERIVED from the two disagreeing
  // rather than assigned when the read starts. Resetting the state in the effect would leave one render
  // in between showing the previous file's bytes under the new file's name -- briefly, and wrongly, and
  // for exactly as long as a reader needs to see it.
  const run = reference.target + '@' + attempt
  const [got, setGot] = useState<{ of: string; content: Content } | null>(null)
  const content: Content = got?.of === run ? got.content : { status: 'loading' }
  // The filename, or the token when the server had no name for it. It is on screen whatever happens
  // next, including before a byte has arrived: a reader kept waiting deserves to know what for, and one
  // looking at a picture deserves to know which file it is when they come to write about it.
  const name = reference.label || reference.token
  useEffect(() => {
    if (!source || !reference.exists) return
    let live = true
    let made: string | null = null
    const abort = new AbortController()
    source(reference.target, { signal: abort.signal }).then(blob => {
      if (!live) return
      // Download headers do not survive createObjectURL. Keep active documents inert
      // here too, rather than allowing a new tab to inherit the board origin.
      const image = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(blob.type.toLowerCase())
      made = URL.createObjectURL(image ? blob : new Blob([blob], { type: 'application/octet-stream' }))
      setGot({ of: run, content: { status: 'shown', url: made, image } })
    }, (failure: unknown) => {
      if (live) setGot({ of: run, content: { status: 'failed', why: (failure as Error).message } })
    })
    // Revoking on a change of target and not only on unmount is the point of doing it here at all. An
    // object URL is a document-scoped handle to the decoded bytes: one left behind holds the whole file
    // in the tab until the tab closes, and a reader scrolling a channel of renders would end the
    // afternoon holding every image they scrolled past.
    return () => { live = false; abort.abort(); if (made) URL.revokeObjectURL(made) }
  }, [source, reference.exists, reference.target, run])

  // Withdrawn, or an id that names nothing: the same chip a dangling #task gets, struck through and not
  // clickable, because it is the same failure and a reader should not have to learn a second shape for
  // it. Emphatically not a broken-image icon -- that reads as "your network", which it is not -- and
  // emphatically not an empty space, which reads as nothing at all.
  if (!reference.exists) return <PlainChip reference={reference}/>
  // No source on this surface. It resolved and this client simply cannot show it here, which is what
  // `inert` already means for a team.
  if (!source) return <span className="reference inert" title={describe(reference)}>{name}</span>
  if (content.status === 'loading') return <span className="reference-file">
    <span className="reference-file-frame"><FileImage size={15}/><span>Loading {name}…</span></span></span>
  // A read that failed is this browser's problem and says so. It must not borrow the withdrawn styling:
  // "the board no longer has this" and "this tab could not fetch it just now" are different facts, and
  // only one of them is worth telling the author about. Hence a retry, which is the whole remedy for
  // the transient half.
  if (content.status === 'failed') return <span className="reference-file">
    <span className="reference-file-frame failed"><ImageOff size={15}/>
      <span>Could not load {name}. {content.why}</span>
      <button type="button" onClick={() => setAttempt(a => a + 1)}>Try again</button></span></span>
  return <span className="reference-file">
    <a href={content.url} download={name} title={'Download ' + name}>
      {content.image ? <img className="reference-file-image" src={content.url} alt={name}/>
        : <span className="reference-file-frame"><FileImage size={15}/>Download {name}</span>}</a>
    <span className="reference-file-name">{name}</span></span>
}

function Chip({ reference, onNavigate }: { reference: BoardReference; onNavigate?: Navigate }) {
  // A file is not wrapped in a preview: the block IS the preview, and an ⓘ button trailing a picture in
  // the middle of a paragraph would offer a hover card reading "resolved board reference" beside the
  // thing itself.
  if (reference.kind === 'file') return <FileBlock reference={reference}/>
  return <ReferencePreview reference={reference}><PlainChip reference={reference} onNavigate={onNavigate}/></ReferencePreview>
}

/**
 * `text` with its references linked, and nothing else changed.
 *
 * <p>The output is React children -- strings and elements -- never markup. These bodies are plain text
 * and stay plain text: agents post code here, so a body holding `<script>` or `&amp;` has to arrive on
 * screen as those characters. Rendering through `dangerouslySetInnerHTML` would have made escaping our
 * problem, and it is not a problem worth owning to underline six tokens.</p>
 */
export function Referenced({ text, references, onNavigate }: {
  text: string; references?: readonly BoardReference[] | null; onNavigate?: Navigate
}) {
  const segments = splitReferences(text, references)
  return <>{segments.map((segment, i) => segment.reference
    ? <Chip key={i} reference={segment.reference} onNavigate={onNavigate}/>
    : segment.text)}</>
}

/**
 * The same, for children React has already built: strings are split, everything else is passed
 * through untouched. That is what lets this run over rendered Markdown without knowing anything about
 * Markdown -- a code span or a link arrives as an element rather than a string, so it is skipped for
 * free rather than by a second implementation of the fence rules.
 */
export function linkifyChildren(children: ReactNode, references?: readonly BoardReference[] | null,
  onNavigate?: Navigate): ReactNode {
  if (!references?.length) return children
  const each = Array.isArray(children) ? children : [children]
  return each.map((child, i) => typeof child === 'string'
    ? <Referenced key={i} text={child} references={references} onNavigate={onNavigate}/>
    : child)
}
