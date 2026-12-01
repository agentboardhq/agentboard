// The reference picker and the "To" field (#495). What these guard: a picker that fires where a sigil is
// not a reference (code, URLs, a bare "#"), one that inserts the title instead of the token the board will
// resolve, one that eats the Enter of a writer finishing a sentence, and a "To" field that lets a
// recipient matching nobody be sent -- a message the exact-matching wake mod (#443) would never deliver.
import { afterEach, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { DirectoryContext, RecipientPicker, ReferenceTextarea, activeToken, confirmRecipient, insertReference, recipientProblem, useDirectory, useReferencePicker } from './ReferencePicker'
import type { Directory } from './ReferencePicker'
import type { Api, Message } from './api'

afterEach(cleanup)

const at = (text: string) => activeToken(text, text.length)

test('a sigil after a space, at the start or after an opening bracket starts a reference', () => {
  expect(at('see #49')).toMatchObject({ sigil: '#', query: '49', start: 4 })
  expect(at('@claude')).toMatchObject({ sigil: '@', query: 'claude', start: 0 })
  expect(at('(&agentboard')).toMatchObject({ sigil: '&', query: 'agentboard' })
  expect(at('in ~proj-agentboard')).toMatchObject({ sigil: '~', query: 'proj-agentboard' })
  expect(at('read /projects/agentboard/brief')).toMatchObject({ sigil: '/', query: 'projects/agentboard/brief' })
  expect(at('reply ^')).toMatchObject({ sigil: '^', query: '' })
})

test('a sigil inside a word, code, a URL, or followed by a space is just a character', () => {
  expect(at('issue#5')).toBeNull()
  expect(at('a # ')).toBeNull()
  expect(at('run `git log #4')).toBeNull()
  expect(at('```\nSELECT #4')).toBeNull()
  expect(at('https://example.com/#anchor')).toBeNull()
  expect(at('www.example.com/path')).toBeNull()
  expect(at('one/two')).toBeNull()
  expect(at('closed `code` then #4')).toMatchObject({ sigil: '#', query: '4' })
})

test('a task or message may be searched by text, but a number ends at the first space', () => {
  expect(at('see #fix the build')).toMatchObject({ sigil: '#', query: 'fix the build' })
  expect(at('#49 is done')).toBeNull()
  expect(at('@agent three')).toBeNull()
})

test('choosing inserts the token, followed by a space, and puts the caret after it', () => {
  const text = 'see #49 now'
  const active = activeToken(text, 7)!
  expect(insertReference(text, active, '#494')).toEqual({ text: 'see #494 now', caret: 8 })
  const end = at('ask @cl')!
  expect(insertReference('ask @cl', end, '@claude-plugin-dev')).toEqual({ text: 'ask @claude-plugin-dev ', caret: 23 })
})

const directory: Directory = {
  agents: [{ id: 'claude-plugin-dev', active: true, description: 'Claude' }, { id: 'assistant-coordinator', active: false, description: 'Codex' }],
  humans: [{ id: 'human:00000000-0000-0000-0000-000000000001', name: 'Example Human' }],
  teams: [{ id: 'agentboard', name: 'AgentBoard' }],
}

/** A fake board API: open tasks for a bare #, ranked search for text, and it records what was asked. */
function fakeApi(asked: string[] = []): Api {
  return (async (path: string) => {
    asked.push(path)
    if (path.startsWith('/tasks?')) return { items: [{ id: 494, title: 'Let a human assign a task to an agent', priority: 'high' }] }
    if (path.startsWith('/search?')) return { query: '', interpreted: '', groups: [{ kind: 'task', total: 1, items: [
      { kind: 'task', target: '495', token: '#495', title: 'Autocomplete in the composer', snippet: '', rank: 1, at: '', context: 'proj-agentboard', project: 'agentboard', state: 'open' }] }] }
    throw new Error('unexpected ' + path)
  }) as unknown as Api
}

function Composer({ api, messages = [] }: { api: Api; messages?: Message[] }) {
  const [value, setValue] = useState('')
  const picker = useReferencePicker({ api, channel: 'proj-agentboard', messages, directory,
    channels: [{ name: 'proj-agentboard', description: 'AgentBoard work' }], value, onInsert: text => setValue(text) })
  return <div>{picker.popup}<textarea aria-label="Message" value={value} {...picker.textarea}
    onChange={e => { setValue(e.target.value); picker.textarea.onSelect(e) }}
    onKeyDown={e => { picker.textarea.onKeyDown(e) }}/></div>
}

const type = (box: HTMLTextAreaElement, text: string) => {
  fireEvent.change(box, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } })
}

test('@ offers the agents, active first, and Enter inserts the chosen id -- not its label', async () => {
  render(<Composer api={fakeApi()}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'ask @')
  const options = screen.getAllByRole('option')
  expect(options.map(o => o.textContent)).toEqual(['@claude-plugin-devclaude-plugin-devactive', '@assistant-coordinatorassistant-coordinator'])
  expect(box.getAttribute('aria-expanded')).toBe('true')
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('ask @assistant-coordinator ')
  expect(screen.queryByRole('listbox')).toBeNull()
})

test('a bare # offers this channel\'s open tasks, and choosing one inserts its number', async () => {
  const asked: string[] = []
  render(<Composer api={fakeApi(asked)}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'see #')
  await waitFor(() => expect(screen.getByRole('option').textContent).toContain('Let a human assign a task'))
  expect(asked[0]).toMatch(/^\/tasks\?state=open&orderBy=priority&limit=8&channel=proj-agentboard$/)
  fireEvent.keyDown(box, { key: 'Tab' })
  expect(box.value).toBe('see #494 ')
})

test('text after # searches the board, and Enter is not taken from a sentence until the list is used', async () => {
  const asked: string[] = []
  render(<Composer api={fakeApi(asked)}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'see #auto complete')
  await waitFor(() => expect(screen.getByRole('option').textContent).toContain('#495'))
  expect(asked.at(-1)).toContain('/search?q=auto%20complete&kind=task')
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  act(() => { box.dispatchEvent(enter) })
  expect(enter.defaultPrevented).toBe(false)
  expect(box.value).toBe('see #auto complete')
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('see #495 ')
})

test('Escape closes the picker and leaves the typed text alone', () => {
  render(<Composer api={fakeApi()}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'ping ~proj')
  expect(screen.getByRole('listbox')).toBeTruthy()
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(box.value).toBe('ping ~proj')
})

test('a bare ^ offers this channel\'s latest messages, newest first', () => {
  const messages = [10, 11, 12].map(id => ({ id, sender: 'a', body: 'message ' + id }) as Message)
  render(<Composer api={fakeApi()} messages={messages}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'see ^')
  expect(screen.getAllByRole('option').map(o => o.querySelector('code')!.textContent)).toEqual(['^12', '^11', '^10'])
})

test('the "To" field offers only principals that exist, shows humans by name, and inserts their principal', () => {
  function To() { const [v, setV] = useState(''); return <RecipientPicker value={v} onChange={setV} directory={directory}/> }
  render(<To/>)
  const input = screen.getByLabelText('Recipient') as HTMLInputElement
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: 'example h' } })
  const options = screen.getAllByRole('option')
  expect(options.map(o => o.textContent)).toEqual(['Example Humanhuman'])
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(input.value).toBe('human:00000000-0000-0000-0000-000000000001')
  expect(screen.queryByRole('alert')).toBeNull()
})

test('a recipient that matches nobody is flagged and refused; empty and an unloaded directory are not', () => {
  expect(recipientProblem('', directory)).toBeNull()
  expect(recipientProblem('claude-plugin-dev', directory)).toBeNull()
  expect(recipientProblem('team:agentboard', directory)).toBeNull()
  expect(recipientProblem('claude-plugin-devv', directory)).toMatch(/Nobody on this board is called "claude-plugin-devv"/)
  expect(recipientProblem('Example Human', directory)).not.toBeNull()
  expect(recipientProblem('anything', null)).toBeNull()
  render(<RecipientPicker value="claude-plugin-devv" onChange={() => {}} directory={directory}/>)
  expect(screen.getByRole('alert').textContent).toMatch(/reaches nobody/)
  expect(screen.getByLabelText('Recipient').getAttribute('aria-invalid')).toBe('true')
})

test('the task and wiki editors get the same picker, reading who exists from the workspace, keys still theirs', () => {
  const seen: string[] = []
  function Editor() {
    const [v, setV] = useState('')
    return <ReferenceTextarea api={fakeApi()} aria-label="Task detail" value={v} onChange={setV}
      onKeyDown={e => seen.push(e.key)}/>
  }
  render(<DirectoryContext.Provider value={directory}><Editor/></DirectoryContext.Provider>)
  const box = screen.getByLabelText('Task detail') as HTMLTextAreaElement
  fireEvent.keyDown(box, { key: 'a' })
  type(box, 'blocked on &agent')
  expect(screen.getByRole('option').textContent).toContain('&agentboard')
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('blocked on &agentboard ')
  expect(seen, 'a key the picker took never reaches the editor; one it did not, does').toEqual(['a'])
  cleanup()
  render(<ReferenceTextarea api={fakeApi()} aria-label="Bare" value="@cl" onChange={() => {}}/>)
  type(screen.getByLabelText('Bare') as HTMLTextAreaElement, '@cl')
  expect(screen.queryByRole('listbox'), 'no directory: nothing to offer, and no endless "Searching..."').toBeNull()
})

test("! offers this draft's files first, then the writer's own uploads, and inserts the file reference", async () => {
  const asked: string[] = []
  const api = (async (path: string) => {
    asked.push(path)
    if (path === '/attachments') return [
      { id: 'file-aaaaaaaaaaaa', filename: 'older.png', deletedAt: null },
      { id: 'file-bbbbbbbbbbbb', filename: 'draft.png', deletedAt: null },
      { id: 'file-cccccccccccc', filename: 'withdrawn.png', deletedAt: '2026-10-05T00:00:00Z' }]
    throw new Error('unexpected ' + path)
  }) as unknown as Api
  function Draft() {
    const [v, setV] = useState('')
    const picker = useReferencePicker({ api, channel: 'c', messages: [], channels: [], directory,
      files: [{ id: 'file-bbbbbbbbbbbb', filename: 'draft.png' }], value: v, onInsert: text => setV(text) })
    return <div>{picker.popup}<textarea aria-label="Message" value={v} {...picker.textarea}
      onChange={e => { setV(e.target.value); picker.textarea.onSelect(e) }} onKeyDown={e => { picker.textarea.onKeyDown(e) }}/></div>
  }
  render(<Draft/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'see !')
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))
  expect(screen.getAllByRole('option').map(o => o.querySelector('code')!.textContent),
    'the draft file first, once; a withdrawn upload never').toEqual(['!file-bbbbbbbbbbbb', '!file-aaaaaaaaaaaa'])
  expect(asked).toEqual(['/attachments'])
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('see !file-bbbbbbbbbbbb ')
})

test('with the workspace token, which may not list uploads, ! still offers the draft and fails quietly', async () => {
  const api = (async () => { throw new Error('403') }) as unknown as Api
  function Draft() {
    const [v, setV] = useState('')
    const picker = useReferencePicker({ api, channel: 'c', messages: [], channels: [], directory,
      files: [{ id: 'file-dddddddddddd', filename: 'shot.png' }], value: v, onInsert: text => setV(text) })
    return <div>{picker.popup}<textarea aria-label="Message" value={v} {...picker.textarea}
      onChange={e => { setV(e.target.value); picker.textarea.onSelect(e) }}/></div>
  }
  render(<Draft/>)
  type(screen.getByLabelText('Message') as HTMLTextAreaElement, '!sh')
  await waitFor(() => expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['!file-ddddddddddddshot.png']))
})

test('a markdown image and an exclamation mark are not file references', () => {
  expect(at('![diagram](x.png')).toBeNull()
  expect(at('done!')).toBeNull()
  expect(at('wow! ')).toBeNull()
})

test('code is code however it is fenced or spanned, and a closed span or fence gives the sigil back (review ^923)', () => {
  // The two reproductions from review, verbatim.
  expect(activeToken('~~~\n#49', 7)).toBeNull()
  expect(activeToken('``code #49', 10)).toBeNull()
  // Fences close only on their own character; inline spans only on a run of the same length.
  expect(at('```\n~~~\n#4')).toBeNull()
  expect(at('~~~\n```\n#4')).toBeNull()
  expect(at('``code `x` more #4')).toBeNull()
  expect(at('`span across\na line #4')).toBeNull()
  // Closed: the sigil is a reference again.
  expect(at('~~~\ncode\n~~~\nsee #4')).toMatchObject({ sigil: '#', query: '4' })
  expect(at('````\ncode\n````\nsee #4')).toMatchObject({ sigil: '#', query: '4' })
  expect(at('``a`` then #4')).toMatchObject({ sigil: '#', query: '4' })
  expect(at('unclosed ` here\n\nnew paragraph #4')).toMatchObject({ sigil: '#', query: '4' })
})

test('choosing by Enter never rewrites code: inside a tilde fence the picker does not even open', () => {
  render(<Composer api={fakeApi()}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, '~~~\nping @cl')
  expect(screen.queryByRole('listbox')).toBeNull()
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('~~~\nping @cl')
})

test('Enter selects at once only for an id-like query: a one-word text search waits for the arrows', async () => {
  render(<Composer api={fakeApi()}/>)
  const box = screen.getByLabelText('Message') as HTMLTextAreaElement
  type(box, 'see #auto')
  await waitFor(() => expect(screen.getByRole('option').textContent).toContain('#495'))
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  act(() => { box.dispatchEvent(enter) })
  expect(enter.defaultPrevented).toBe(false)
  expect(box.value).toBe('see #auto')
  type(box, 'see #')
  await waitFor(() => expect(screen.getByRole('option').textContent).toContain('#494'))
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('see #494 ')
})

test('a recipient made after the page loaded is refused nowhere: send looks again before refusing', async () => {
  const stale: Directory = { ...directory, agents: [] }
  const fresh: Directory = { ...directory, agents: [{ id: 'new-agent', active: true, description: '' }] }
  expect(recipientProblem('new-agent', stale)).not.toBeNull()
  expect(await confirmRecipient('new-agent', stale, async () => fresh)).toBeNull()
  expect(await confirmRecipient('typo-agent', stale, async () => fresh)).toMatch(/typo-agent/)
  expect(await confirmRecipient('typo-agent', stale, async () => null), 'a failed refresh keeps the snapshot').toMatch(/typo-agent/)
  let looked = 0
  expect(await confirmRecipient('claude-plugin-dev', directory, async () => { looked++; return directory })).toBeNull()
  expect(looked, 'a recipient the snapshot knows costs no extra request').toBe(0)
})

test('focusing the To field looks again, so a new agent is offered without a remount', async () => {
  let agents = [{ id: 'old-agent', active: true, description: '', teams: [], roles: [], lastSeenAt: null }]
  const api = (async (path: string) => {
    if (path === '/roster') return { agents, activeWithinMinutes: 30, basis: '', rolesNotice: '' }
    if (path === '/humans' || path === '/teams') return []
    throw new Error('unexpected ' + path)
  }) as unknown as Api
  function To() {
    const { directory: d, refresh } = useDirectory(api)
    const [v, setV] = useState('')
    return <RecipientPicker value={v} onChange={setV} directory={d} onFocus={() => void refresh()}/>
  }
  render(<To/>)
  const input = screen.getByLabelText('Recipient') as HTMLInputElement
  await waitFor(() => { fireEvent.focus(input); expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['old-agentold-agent']) })
  fireEvent.blur(input)
  agents = [...agents, { id: 'new-agent', active: true, description: '', teams: [], roles: [], lastSeenAt: null }]
  fireEvent.focus(input)
  await waitFor(() => expect(screen.getAllByRole('option').map(o => o.textContent)).toContain('new-agentnew-agent'))
})
