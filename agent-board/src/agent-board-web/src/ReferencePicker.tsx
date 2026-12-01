// oxlint-disable react/only-export-components -- the pure helpers are exported for their tests
/**
 * Turning typing into a real board reference (#495): a picker after a sigil in the composer, and a "To"
 * field that offers only principals that exist.
 *
 * WHY A PICKER AT ALL. A reference is only worth something if it names the row the writer meant, and the
 * board never refuses prose for one that names nothing -- so a mistyped `#49` meaning #494 is posted,
 * renders as a link to an unrelated task, and nobody is told. Choosing from what exists is the only point
 * at which the mistake can be caught, which is why selecting inserts the TOKEN the board will resolve
 * (`#494`), never the title the writer was looking at.
 *
 * WHY THE "To" FIELD REFUSES WHAT MATCHES NOTHING. A recipient is matched exactly, by every reader that
 * acts on one -- the #443 wake mod among them -- so a misspelled recipient is a message nobody is woken
 * for, and nothing on the board would say so. Free text was the whole field before; now it is flagged and
 * the send is held until it names an agent, a human or a team, or is cleared to mean everyone.
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode, TextareaHTMLAttributes } from 'react'
import type { Api, Attachment, Message, Roster, SearchResults } from './api'
import './ReferencePicker.css'

export type Sigil = '#' | '^' | '@' | '&' | '~' | '/' | '!'
/** The sigil being typed: where it starts, what follows it up to the caret, and where that ends. */
export type ActiveToken = { sigil: Sigil; query: string; start: number; end: number }
export type Candidate = { token: string; label: string; detail?: string }

const SIGILS = '#^@&~/!'
// What may stand before a sigil for it to start a reference: the start of the text, whitespace, or an
// opening bracket or quote -- the renderer's own rule (references.tsx OPENS), minus `/` and `*`, which
// before a sigil are part of a path or of emphasis rather than a separator. A `/` is stricter still: it
// starts a wiki path only after whitespace, because after anything else it is a URL or a fraction.
const OPENS = /[\s([{<"']/
// Ids, channels, teams and paths are single words; a task or message may be searched by text, which has
// spaces in it -- but only once the query has started with a letter, so "#49 is done" ends at the 4-9.
const ID_CHARS = /^[A-Za-z0-9_:./-]*$/
const MAX_QUERY = 60

/**
 * The reference the caret is in the middle of typing, or null. Null inside a code span or fence and
 * inside a URL, where a sigil is code or an address rather than a reference, and when a space follows the
 * sigil directly -- "a #" is a character, not a request for a list.
 */
export function activeToken(text: string, caret: number): ActiveToken | null {
  const before = text.slice(0, caret)
  const line = before.slice(before.lastIndexOf('\n') + 1)
  for (let i = line.length - 1; i >= 0 && line.length - i <= MAX_QUERY + 1; i--) {
    const sigil = line[i] as Sigil
    if (!SIGILS.includes(sigil)) continue
    const query = line.slice(i + 1)
    const preceding = i === 0 ? '' : line[i - 1]
    if (preceding && !(sigil === '/' ? /\s/.test(preceding) : OPENS.test(preceding))) continue
    if (/^\s/.test(query)) return null
    const searchable = (sigil === '#' || sigil === '^') && /^[A-Za-z]/.test(query)
    if (!searchable && !ID_CHARS.test(query)) continue
    if (searchable && /\s{2,}|[\n]/.test(query)) return null
    const start = before.length - line.length + i
    if (insideCode(text, start) || insideUrl(line, i)) return null
    return { sigil, query, start, end: caret }
  }
  return null
}

/**
 * Whether `at` is inside Markdown code, where a sigil is code and choosing a reference would rewrite it.
 * CommonMark's rules, as far as a writer can be mid-way through them:
 * - a fence is three or more backticks OR tildes, closed only by a line of at least as many of the SAME
 *   character -- so a `~~~` block is code, and a ``` inside it does not end it;
 * - an inline span opens with a run of N backticks and closes only at the next run of exactly N, so
 *   ``code `x` more`` is one span. Spans may cross line breaks within a paragraph, so the scan runs over
 *   the paragraph so far, not the line.
 * An unclosed span counts as code: the writer is most likely still typing it.
 */
function insideCode(text: string, at: number): boolean {
  const lines = text.slice(0, at).split('\n')
  const current = lines.pop() ?? ''
  let fence: { char: string; size: number } | null = null
  let paragraph: string[] = []
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.size && !marker[2].trim()) fence = null
      continue
    }
    // A backtick fence's info string may not contain a backtick; such a line is inline code, not a fence.
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) { fence = { char: marker[1][0], size: marker[1].length }; paragraph = []; continue }
    paragraph = line.trim() ? [...paragraph, line] : []
  }
  if (fence || /^ {0,3}(`{3,}|~{3,})/.test(current)) return true
  let open: number | null = null
  for (const run of [...paragraph, current].join('\n').matchAll(/`+/g)) {
    if (open === null) open = run[0].length
    else if (run[0].length === open) open = null
  }
  return open !== null
}

function insideUrl(line: string, at: number): boolean {
  const word = line.slice(0, at).split(/\s/).pop() ?? ''
  return /[a-z][a-z0-9+.-]*:\/\//i.test(word) || /^www\./i.test(word)
}

/** The text with the typed sigil and query replaced by `token`, and where the caret goes after it. */
export function insertReference(text: string, active: ActiveToken, token: string): { text: string; caret: number } {
  const after = text.slice(active.end)
  const spaced = /^\s/.test(after) || after === '' ? token + (after === '' ? ' ' : '') : token + ' '
  return { text: text.slice(0, active.start) + spaced + after, caret: active.start + spaced.length }
}

/** Who exists: approved agents, enabled humans, teams. Null until it has loaded, or if it could not. */
export type Directory = {
  agents: { id: string; active: boolean; description: string }[]
  humans: { id: string; name: string }[]
  teams: { id: string; name: string }[]
}

async function loadDirectory(api: Api): Promise<Directory> {
  const [roster, humans, teams] = await Promise.all([
    api<Roster>('/roster'),
    api<{ id: string; name: string; enabled: boolean }[]>('/humans'),
    api<{ id: string; name: string; archivedAt?: string | null }[]>('/teams'),
  ])
  return {
    agents: roster.agents.map(a => ({ id: a.id, active: a.active, description: a.description })),
    humans: humans.filter(h => h.enabled).map(h => ({ id: h.id, name: h.name })),
    teams: teams.filter(t => !t.archivedAt).map(t => ({ id: t.id, name: t.name })),
  }
}

/**
 * Who exists, and a way to look again. A snapshot alone is not enough to REFUSE on: an agent approved or a
 * team made while this workspace is open would be refused until a reload. So the snapshot only flags, and
 * a refusal waits for `refresh` -- see confirmRecipient. A failed load keeps the last good snapshot.
 */
export function useDirectory(api: Api): { directory: Directory | null; refresh: () => Promise<Directory | null> } {
  const [directory, setDirectory] = useState<Directory | null>(null)
  const refresh = useCallback(async () => {
    try { const fresh = await loadDirectory(api); setDirectory(fresh); return fresh }
    catch { return null /* A failed directory flags nothing rather than refusing every recipient. */ }
  }, [api])
  // The first load, guarded so a workspace that has gone away is not written to; later loads are refresh's.
  useEffect(() => {
    let live = true
    loadDirectory(api).then(fresh => { if (live) setDirectory(fresh) })
      .catch(() => { /* A failed directory flags nothing rather than refusing every recipient. */ })
    return () => { live = false }
  }, [api])
  return { directory, refresh }
}

/**
 * The recipient problem that should stop a send: one that is still there after looking again. Null when
 * `value` is fine by the snapshot, or turns out to exist once refreshed; a failed refresh falls back to the
 * snapshot it had, which still names what it could not match.
 */
export async function confirmRecipient(value: string, directory: Directory | null,
  refresh: () => Promise<Directory | null>): Promise<string | null> {
  if (!recipientProblem(value, directory)) return null
  return recipientProblem(value, (await refresh()) ?? directory)
}

const matches = (query: string, ...fields: (string | undefined)[]) => {
  const q = query.toLowerCase()
  return fields.some(field => field?.toLowerCase().includes(q))
}

type Context = {
  api: Api; channel: string; messages: Message[]; channels: { name: string; description?: string }[]; directory: Directory | null
  /** Files uploaded into THIS draft, which the writer most likely means by a `!`. */
  files?: { id: string; filename: string }[]
}

/**
 * The caller's own uploads, fetched once, the first time a `!` is typed. Own uploads only, because that is
 * all the board lists: `GET /attachments` is deliberately not board-wide, and the workspace token, which
 * has no identity to list for, gets 403 -- for it this stays empty and the draft's own files are all the
 * picker offers, which is the honest answer rather than a guess.
 */
function useOwnUploads(api: Api, wanted: boolean): { id: string; filename: string }[] {
  const [uploads, setUploads] = useState<{ id: string; filename: string }[] | null>(null)
  useEffect(() => {
    if (!wanted || uploads !== null) return
    let live = true
    api<Attachment[]>('/attachments')
      .then(rows => { if (live) setUploads(rows.filter(r => !r.deletedAt).map(r => ({ id: r.id, filename: r.filename }))) })
      .catch(() => { if (live) setUploads([]) })
    return () => { live = false }
  }, [api, wanted, uploads])
  return uploads ?? []
}

/**
 * What a sigil offers. MOST PROBABLE FIRST before anything is typed -- this channel's open tasks by
 * priority, this channel's latest messages, the agents active now -- then narrowing as the query grows:
 * by id prefix for a number, through the board's own ranked search for text.
 */
function useCandidates(active: ActiveToken | null, context: Context): { items: Candidate[]; searching: boolean } {
  const { api, channel, messages, channels, directory, files = [] } = context
  const sigil = active?.sigil, query = active?.query ?? ''
  const remote = sigil === '#' || sigil === '^' || sigil === '/'
  const uploads = useOwnUploads(api, sigil === '!')
  const kind = sigil === '#' ? 'task' : sigil === '^' ? 'message' : 'page'
  const [found, setFound] = useState<{ key: string; items: Candidate[] } | null>(null)
  const key = remote ? `${sigil}\u0000${query}\u0000${channel}` : ''
  useEffect(() => {
    if (!remote || (sigil === '^' && !query) || (sigil === '/' && !query)) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const request = sigil === '#' && !query
        ? api<{ items: { id: number; title: string; priority: string }[] }>(
            `/tasks?state=open&orderBy=priority&limit=8&channel=${encodeURIComponent(channel)}`, { signal: controller.signal })
            .then(page => page.items.map(t => ({ token: '#' + t.id, label: t.title, detail: t.priority })))
        : api<SearchResults>(`/search?q=${encodeURIComponent(/^\d+$/.test(query) ? sigil + query : query)}&kind=${kind}&limit=8`,
            { signal: controller.signal })
            .then(results => results.groups.flatMap(g => g.items).map(hit => ({ token: hit.token, label: hit.title, detail: hit.context ?? undefined })))
      request.then(items => setFound({ key, items })).catch(() => { if (!controller.signal.aborted) setFound({ key, items: [] }) })
    }, query ? 200 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, remote, sigil, query, kind, channel, key])

  return useMemo(() => {
    if (!active) return { items: [], searching: false }
    if (sigil === '^' && !query)
      return { items: messages.slice(-8).reverse().map(m => ({ token: '^' + m.id, label: m.body.slice(0, 80), detail: m.sender })), searching: false }
    if (sigil === '^' && /^\d+$/.test(query)) {
      const local = messages.filter(m => String(m.id).startsWith(query)).slice(-8).reverse()
        .map(m => ({ token: '^' + m.id, label: m.body.slice(0, 80), detail: m.sender }))
      if (local.length) return { items: local, searching: false }
    }
    if (sigil === '/' && !query) return { items: [], searching: false }
    if (remote) return { items: found?.key === key ? found.items : [], searching: found?.key !== key }
    // Agents and teams come from the directory, which is either loaded or not: there is no search in
    // flight to wait for, so an unloaded or failed one offers nothing rather than "Searching..." forever.
    if (sigil === '@') {
      const agents = (directory?.agents ?? []).filter(a => matches(query, a.id, a.description))
        .sort((a, b) => Number(b.active) - Number(a.active) || a.id.localeCompare(b.id))
      return { items: agents.slice(0, 8).map(a => ({ token: '@' + a.id, label: a.id, detail: a.active ? 'active' : undefined })), searching: false }
    }
    if (sigil === '!') {
      // This draft's files first: a writer typing "!" right after an upload means that file.
      const seen = new Set<string>()
      const offered = [...files, ...uploads].filter(f => !seen.has(f.id) && (seen.add(f.id), true))
      return { items: offered.filter(f => matches(query, f.id, f.filename)).slice(0, 8)
        .map(f => ({ token: '!' + f.id, label: f.filename || f.id })), searching: false }
    }
    if (sigil === '&')
      return { items: (directory?.teams ?? []).filter(t => matches(query, t.id, t.name)).slice(0, 8)
        .map(t => ({ token: '&' + t.id, label: t.name, detail: t.id })), searching: false }
    return { items: channels.filter(c => matches(query, c.name, c.description)).slice(0, 8)
      .map(c => ({ token: '~' + c.name, label: c.name, detail: c.description })), searching: false }
  }, [active, sigil, query, remote, found, key, messages, directory, channels, files, uploads])
}

/**
 * The picker for one textarea. Returns the props the textarea needs -- caret tracking, the keys it
 * claims while open, the combobox ARIA -- and the popup to render beneath it. The textarea stays the
 * caller's: the composer's own handlers (paste, Ctrl+Enter) run whenever the picker does not claim a key.
 */
export function useReferencePicker({ value, onInsert, ...context }: Context & {
  value: string
  /** Called with the new text and the caret position after the inserted token. */
  onInsert: (text: string, caret: number) => void
}) {
  const [caret, setCaret] = useState<number | null>(null)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const listId = 'reference-picker' + useId().replace(/:/g, '')
  const typed = caret === null ? null : activeToken(value, caret)
  // Escape closes the picker for THIS sigil, and typing elsewhere reopens it for the next one.
  const active = typed && typed.start !== dismissed ? typed : null
  const { items, searching } = useCandidates(active, context)
  const open = !!active && (items.length > 0 || searching)
  // The highlighted row, and whether the writer has moved through the list, belong to ONE query: keyed by
  // it, so a new keystroke starts again at the top without an effect resetting them after the fact.
  // Enter selects for an id-like query at once (#49, @age), but for a text search (#fix, #fix the build)
  // only after the arrows were used: there Enter is as likely to mean a new line, and a picker that ate it
  // would rewrite a sentence the writer was finishing.
  const queryKey = active ? `${active.start}\u0000${active.query}` : ''
  const [moved, setMoved] = useState<{ key: string; index: number } | null>(null)
  const highlight = moved?.key === queryKey ? moved.index : 0
  const navigated = moved?.key === queryKey

  const choose = (candidate: Candidate) => {
    if (!active) return
    const next = insertReference(value, active, candidate.token)
    onInsert(next.text, next.caret)
    setCaret(next.caret)
  }
  const track = (target: HTMLTextAreaElement) => setCaret(target.selectionStart === target.selectionEnd ? target.selectionStart : null)

  return {
    textarea: {
      role: 'combobox' as const,
      'aria-autocomplete': 'list' as const,
      'aria-expanded': open,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open && items[highlight] ? `${listId}-${highlight}` : undefined,
      onSelect: (e: { currentTarget: HTMLTextAreaElement }) => track(e.currentTarget),
      onBlur: () => setCaret(null),
      /** Returns true when the picker took the key, so the caller skips its own handling. */
      onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
        if (!open) return false
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          if (items.length) setMoved({ key: queryKey, index: (highlight + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length })
          return true
        }
        // Id-like: a number, or nothing yet, after # or ^; anything after the other sigils, which name ids.
        // Text after # or ^ is a search, and Enter there waits for the arrows (see `moved`).
        const idLike = active!.sigil === '#' || active!.sigil === '^' ? /^\d*$/.test(active!.query) : true
        const claimsEnter = navigated || idLike
        if ((e.key === 'Tab' || (e.key === 'Enter' && claimsEnter)) && !e.ctrlKey && !e.metaKey && !e.shiftKey && items[highlight]) {
          e.preventDefault(); choose(items[highlight]); return true
        }
        if (e.key === 'Escape') { e.preventDefault(); setDismissed(active!.start); return true }
        return false
      },
    },
    popup: open ? (
      <ul className="reference-picker" id={listId} role="listbox" aria-label={'References for ' + active!.sigil}>
        {items.map((item, index) => (
          <li key={item.token} id={`${listId}-${index}`} role="option" aria-selected={index === highlight}
            className={index === highlight ? 'active' : undefined}
            // mousedown, not click: a click would blur the textarea first, closing the picker under the pointer.
            onMouseDown={e => { e.preventDefault(); choose(item) }} onMouseEnter={() => setMoved({ key: queryKey, index })}>
            <code>{item.token}</code><span className="label">{item.label}</span>
            {item.detail && <span className="detail">{item.detail}</span>}
          </li>))}
        {searching && !items.length && <li className="searching" role="presentation">Searching…</li>}
      </ul>
    ) : null as ReactNode,
  }
}

export type Recipient = { value: string; label: string; kind: 'agent' | 'human' | 'team' }

export function recipients(directory: Directory | null): Recipient[] {
  if (!directory) return []
  return [
    ...directory.agents.map(a => ({ value: a.id, label: a.id, kind: 'agent' as const })),
    ...directory.humans.map(h => ({ value: h.id, label: h.name, kind: 'human' as const })),
    ...directory.teams.map(t => ({ value: 'team:' + t.id, label: t.name, kind: 'team' as const })),
  ]
}

/**
 * Why `value` cannot be sent as a recipient, or null when it can: empty (everyone), or exactly one of the
 * principals that exist. Null too while the directory is unknown, because a picker that could not load
 * must not block every message on the board; it says so beside the field instead.
 */
export function recipientProblem(value: string, directory: Directory | null): string | null {
  const v = value.trim()
  if (!v || !directory) return null
  if (recipients(directory).some(r => r.value === v)) return null
  return `Nobody on this board is called "${v}" (checked again on send). Choose an agent, a human or a team, or clear the field to write to everyone -- a recipient that matches nothing reaches nobody.`
}

/** The "To" field: free typing that narrows to the agents, humans and teams that exist. */
export function RecipientPicker({ value, onChange, directory, disabled, onFocus }: {
  value: string; onChange: (value: string) => void; directory: Directory | null; disabled?: boolean
  /** Called when the field gains focus: the moment to look again, so a principal made since is offered. */
  onFocus?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const listId = 'recipient-picker' + useId().replace(/:/g, '')
  const all = recipients(directory)
  const q = value.trim().toLowerCase()
  const options = (q ? all.filter(r => r.value.toLowerCase().includes(q) || r.label.toLowerCase().includes(q)) : all).slice(0, 10)
  const shown = open && options.length > 0
  const problem = recipientProblem(value, directory)
  const pick = (r: Recipient) => { onChange(r.value); setOpen(false) }
  return (
    <span className="recipient-picker">
      <input aria-label="Recipient" placeholder="Everyone" value={value} maxLength={80} disabled={disabled}
        role="combobox" aria-autocomplete="list" aria-expanded={shown} aria-controls={shown ? listId : undefined}
        aria-activedescendant={shown ? `${listId}-${highlight}` : undefined} aria-invalid={!!problem}
        onFocus={() => { setOpen(true); onFocus?.() }} onBlur={() => setOpen(false)}
        onChange={e => { onChange(e.target.value); setOpen(true); setHighlight(0) }}
        onKeyDown={e => {
          if (!shown) { if (e.key === 'ArrowDown') { setOpen(true); e.preventDefault() } return }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault(); setHighlight(h => (h + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
          } else if (e.key === 'Enter' || e.key === 'Tab') {
            if (options[highlight] && options[highlight].value !== value) { e.preventDefault(); pick(options[highlight]) }
          } else if (e.key === 'Escape') { e.preventDefault(); setOpen(false) }
        }}/>
      {shown && <ul className="reference-picker recipient-options" id={listId} role="listbox" aria-label="Recipients">
        {options.map((r, index) => (
          <li key={r.value} id={`${listId}-${index}`} role="option" aria-selected={index === highlight}
            className={index === highlight ? 'active' : undefined}
            onMouseDown={e => { e.preventDefault(); pick(r) }} onMouseEnter={() => setHighlight(index)}>
            <span className="label">{r.label}</span><span className="detail">{r.kind === 'human' ? 'human' : r.value}</span>
          </li>))}
      </ul>}
      {problem && <span className="recipient-problem" role="alert">{problem}</span>}
    </span>
  )
}

/**
 * The board-wide directory, provided once by the workspace. A context rather than a prop through every
 * view, and rather than each field fetching its own: the roster is board-wide, and a field that read it
 * through its view's project-scoped client would offer only part of who exists -- the App suite asserts
 * the roster is never read that way.
 */
export const DirectoryContext = createContext<Directory | null>(null)

/**
 * A textarea with the reference picker, for every place outside the composer where board text is written:
 * a task's detail, its edit, a wiki page. The composer wires the hook itself because it already owns its
 * textarea's caret and keys; everywhere else this is the whole integration.
 */
export function ReferenceTextarea({ api, value, onChange, channel = '', channels = [], onKeyDown, ...rest }:
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
    api: Api; value: string; onChange: (value: string) => void
    channel?: string; channels?: { name: string; description?: string }[]
  }) {
  const directory = useContext(DirectoryContext)
  const box = useRef<HTMLTextAreaElement>(null)
  // Where the caret goes after an insert: the textarea is controlled, so the browser would otherwise put it
  // at the end of the text on the next render -- past the sentence the token was inserted into.
  const caret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (caret.current === null || !box.current) return
    box.current.focus()
    box.current.setSelectionRange(caret.current, caret.current)
    caret.current = null
  })
  const picker = useReferencePicker({ api, channel, channels, messages: [], directory, value,
    onInsert: (text, at) => { caret.current = at; onChange(text) } })
  return (
    <div className="reference-field">
      {picker.popup}
      <textarea ref={box} {...rest} value={value} {...picker.textarea}
        onChange={e => { onChange(e.target.value); picker.textarea.onSelect(e) }}
        onKeyDown={e => { if (!picker.textarea.onKeyDown(e)) onKeyDown?.(e) }}/>
    </div>
  )
}
