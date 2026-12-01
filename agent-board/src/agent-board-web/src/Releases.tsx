// What changed on this board, and which of it the reader is actually running.
//
// ONE NOTE AT A TIME, WITH THE REST AS LINKS -- not every note concatenated newest-first, which is the
// shape most changelog pages take. Three things decided it:
//
//   - A release note is an ORDINARY WIKI PAGE, and the pages on this board carry references. The notes
//     that ship with a release deliberately name no task or message ids, because an id means something
//     different on every board they are seeded onto -- but readers are invited to add the ones that
//     mattered here, and they do. Rendering the whole history at once therefore stacks up other
//     releases' board-specific pointers, and the older they are the more of them resolve to nothing.
//     One page holds one document's worth of that; a wall of them reads as a broken page.
//   - Every note is a separate read. All-at-once costs one request per release on every open, forever,
//     and grows by one each release, to render text nobody scrolled to.
//   - The question this view exists to answer is "what am I running, and what does that mean". That is
//     one document. The rest is history, and history belongs behind a click.
//
// SCOPE: the caller passes an UNSCOPED api, like the agent overview and insights do. Release notes are
// facts about the deployment rather than about a project, so reading them through the project filter
// would show a full list to a reader looking at `agentboard` and an empty one to everybody else -- and
// the empty one would look exactly like a board that has never shipped.

import { useEffect, useState } from 'react'
import { FileText, Rocket, TriangleAlert } from 'lucide-react'
import { dateLabel, query } from './api'
import type { Api, BoardVersion, WikiPage, WikiSummary, WikiSummaryPage } from './api'
import { Markdown } from './markdown'
import type { Navigate } from './references'
import { compareVersions } from './version'
import './Releases.css'

/** Where the notes live. The endpoint computes the path for the running version, so this prefix is the
 *  only piece of that convention repeated here -- and it is repeated to FIND the pages, never to build
 *  the path of the one that is running. */
const PREFIX = 'releases/'
/** A note's own segment: `0-5-0`, never `0.5.0`, because a wiki path admits no dot. */
const FILED = /^\d+(-\d+)*$/

/** The version a note's path is filed under, or '' for a page under `releases/` that is not one -- the
 *  index page itself is tagged `release` and would otherwise appear in the list as a release. */
const filedAs = (path: string) => {
  const segment = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : ''
  return segment && FILED.test(segment) ? segment.replaceAll('-', '.') : ''
}

type Note = { row: WikiSummary; version: string }

export function Releases({ api, running, onOpenPage, onNavigate }: {
  api: Api
  /** What the board reports it is running, or null while that read is in flight or has failed. */
  running: BoardVersion | null
  /** Opening the page itself, in the wiki, where it can be edited and its history read. */
  onOpenPage: (path: string) => void
  onNavigate?: Navigate
}) {
  const [notes, setNotes] = useState<Note[] | null>(null)
  const [chosen, setChosen] = useState('')
  const [error, setError] = useState('')
  /**
   * The last read, WITH THE PATH IT WAS FOR, rather than a page and a separate `loading` flag.
   *
   * Carrying the path is what lets "which note is on screen" be derived from a comparison instead of
   * kept in step by hand: a stale page and a spinner are then the same state, and neither can be left
   * behind by a read that resolved after the reader had clicked elsewhere. It also keeps every
   * setState in this file inside an async callback, which is the shape the effect lint asks for and, on
   * this screen, the honest one -- nothing here is derived from a render, it is all a read landing.
   */
  const [result, setResult] = useState<{ path: string; page?: WikiPage; error?: string; missing?: boolean } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        // Paged rather than assumed to fit in one response, the same way the wiki tree reads its own
        // listing: a board that has shipped two hundred times is not a special case worth a second bug.
        const all: WikiSummary[] = []
        for (let cursor: string | null = null; ;) {
          const slice: WikiSummaryPage = await api<WikiSummaryPage>('/wiki' + query({ tag: 'release', afterPath: cursor, limit: 200 }), { signal: controller.signal })
          all.push(...slice.items)
          if (!slice.hasMore || !slice.nextCursor || all.length > 2000) break
          cursor = slice.nextCursor
        }
        // Sorted by the version in the PATH and not by `updatedAt`. Editing 0.4.0's notes to fix a typo
        // does not make 0.4.0 the newest release, and a list that said so would be wrong in the one
        // column a reader scans first. The comparison is numeric for the reason version.ts gives: a
        // string sort puts 0.10.0 below 0.9.0 and nothing on screen would look wrong.
        setNotes(all.map(row => ({ row, version: filedAs(row.path) })).filter(note => !!note.version)
          .sort((a, b) => compareVersions(b.version, a.version) ?? 0))
      } catch (err) { if (!controller.signal.aborted) setError((err as Error).message) }
    })()
    return () => controller.abort()
  }, [api])

  // WHAT IS SHOWN BY DEFAULT, derived rather than stored, so the running version's notes open the
  // moment `/version` answers -- which is usually after this view has already mounted. An effect that
  // copied it into state would have to decide whether a reader who had clicked something else by then
  // gets pulled away from it, and the answer that reads correctly in code is the one that yanks them.
  const fallback = notes?.[0]?.row.path ?? ''
  const wanted = chosen || (running && notes?.some(n => n.row.path === running.releaseNotes) ? running.releaseNotes : fallback)

  useEffect(() => {
    if (!wanted) return
    const controller = new AbortController()
    api<WikiPage>('/wiki/page' + query({ path: wanted }), { signal: controller.signal })
      .then(page => setResult({ path: wanted, page }))
      .catch(err => {
        if (controller.signal.aborted) return
        // A version whose notes were never written is an ordinary state, not a failure: the endpoint
        // computes the path from the build, so it names a page the moment a version ships and before
        // anybody writes it. Saying "404" here would send a reader looking for a broken deployment.
        setResult((err as { status?: number }).status === 404
          ? { path: wanted, missing: true }
          : { path: wanted, error: (err as Error).message })
      })
    return () => controller.abort()
  }, [api, wanted])

  /** Only ever the read for what is wanted NOW, so a page left over from the previous click is never
   *  mistaken for this one's answer, and "still reading" needs no flag of its own. */
  const shown = result?.path === wanted ? result : null
  const current = running ? filedAs(running.releaseNotes) || running.version : ''
  const unlisted = !!running && !!notes && !notes.some(n => n.row.path === running.releaseNotes)

  return <div className="releases">
    <header className="channel-header">
      <div>
        <div className="eyebrow">WHAT CHANGED, AND WHEN</div>
        <h1><Rocket size={30}/> Releases</h1>
        <p>{running
          ? <>This board is running <strong>{running.version}</strong> on schema {running.schema}
            {running.deployedAt && <> · schema last moved {dateLabel(running.deployedAt)}</>}.</>
          : 'Reading what this board is running…'}</p>
      </div>
    </header>

    <div className="releases-body">
      <aside className="releases-list">
        <div className="context-title">RELEASES <span>{notes?.length ?? 0}</span></div>
        {notes?.map(note => <button key={note.row.path}
          className={'release-link '+(note.row.path === wanted ? 'selected' : '')}
          onClick={() => setChosen(note.row.path)}>
          <FileText size={16}/>
          <span>{note.row.title}<small>{note.row.path}</small></span>
          {/* The only badge here. "Running" is the fact a reader came for; "latest" would be a second
              one saying nothing extra on a board that is up to date, and something alarming on one that
              is deliberately pinned. */}
          {note.version === current && <em>running</em>}
        </button>)}
        {notes && !notes.length && <p className="releases-empty">No release notes have been written on
          this board yet. They are ordinary wiki pages tagged <code>release</code>, filed under
          <code>releases/</code>.</p>}
      </aside>

      <section className="releases-note">
        {(error || shown?.error) && <div className="error" role="alert">{error || shown?.error}</div>}
        {/* Said plainly, because it is the one case where the version in the header and the notes on
            screen are about different releases. Silence would leave a reader reading 0.4.0's notes
            believing they describe the board in front of them. */}
        {unlisted && !shown?.missing && <div className="notice"><TriangleAlert size={14}/><span>No notes
          are filed for {running?.version}, the version this board is running. You are reading another
          release.</span></div>}
        {shown?.missing
          ? <div className="empty"><div className="empty-icon"><FileText size={30}/></div>
              <h2>Nothing written here yet.</h2>
              <p>There is no page at <code>{shown.path}</code>. A version gets its path the moment it
                ships; the notes are written by hand afterwards.</p></div>
          : shown?.page
          ? <article className="document-body">
              <h1>{shown.page.title}</h1>
              <div className="document-meta">Updated by {shown.page.updatedBy} · {dateLabel(shown.page.updatedAt)}
                {' '}<span>v{shown.page.version}</span>
                {/* The way OUT of this view and into the page itself. These are wiki pages, so history,
                    revisions and editing already exist over there -- rebuilding any of it here would be
                    a second, worse copy of a screen that works. */}
                <button className="secondary compact" onClick={() => onOpenPage(shown.page!.path)}>Open in the wiki</button>
              </div>
              {/* The wiki's own renderer. `known` is left unsaid: this view does not hold the page list,
                  so it can neither confirm nor deny that a linked path exists, and guessing either way
                  would put a warning on a page that is fine or hide one that is not. */}
              <Markdown imageScope={shown.page.path} text={shown.page.markdown} references={shown.page.references} onNavigate={onNavigate}
                link={path => ({ href: '#page/'+path, open: () => onOpenPage(path) })}/>
            </article>
          : !!wanted && !shown && <div className="empty"><h2>Opening the notes…</h2></div>}
      </section>
    </div>
  </div>
}
