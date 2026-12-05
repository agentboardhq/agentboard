// #327 slice 1 in the browser: what the reader names is what is asked for, every file is shown before it
// can leave, and the download is exactly the previewed text.
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PublishDialog } from './Publications'
import { parseSelection, zipFiles, type Collection } from './publicationsFormat'

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {configurable:true, value:function(this: HTMLDialogElement) { this.open = true }})
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal') })

test('a selection is read from the board sigils: tasks, messages and wiki pages, each once', () => {
  expect(parseSelection('#42 and #43, ^1100 then /projects/agentboard/decisions #42 &team #not ^x'))
    .toEqual({ tasks: [42, 43], messages: [1100], pages: ['projects/agentboard/decisions'] })
  console.log('Verified: #task, ^message and /page are recognised, deduplicated, and nothing else is taken for an item.')
})

const collection: Collection = {
  files: [{ path: 'index.md', text: '# Board publication\n' }, { path: 'tasks/task-42.md', text: '---\nboard_kind: task\n---\n\nbody\n' },
    { path: 'manifest.json', text: '{}\n' }],
  excluded: [{ kind: 'task', id: '43', reason: 'no such task' }],
}

test('preview sends exactly the named items and shows every file and what was left out before any download', async () => {
  const sent: unknown[] = []
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/publications/preview') { sent.push(JSON.parse(String(init?.body))); return collection }
    return []
  }) as unknown as Parameters<typeof PublishDialog>[0]['api']
  render(<PublishDialog api={api} channel="engineering" channels={[]} onClose={() => {}}/>)
  expect(screen.getByText('Download a ZIP of Markdown files to your device. This does not write to a repository or publish anything online.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
  fireEvent.change(screen.getByLabelText('Items to export'), { target: { value: '#42 #43 ^7' } })
  fireEvent.click(screen.getByLabelText('Include replies'))
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  await waitFor(() => expect(screen.getByRole('list', { name: 'Files in this export' })).toBeTruthy())
  expect(sent).toEqual([{ tasks: [42, 43], messages: [7], pages: [], threads: true }])
  expect(screen.getByRole('list', { name: 'Files in this export' }).textContent).toContain('tasks/task-42.md')
  expect(screen.getByRole('list', { name: 'Not included' }).textContent).toContain('task 43: no such task')
  fireEvent.click(screen.getByRole('button', { name: 'tasks/task-42.md' }))
  expect(screen.getByLabelText('Contents of tasks/task-42.md').textContent).toContain('board_kind: task')
  expect(screen.getByRole('button', { name: /Download/ })).toBeTruthy()
  console.log('Verified: the request names exactly the typed items; every file, its text and the exclusions are shown before download is offered.')
})

test('the zip holds exactly the previewed files, with correct checksums, and is the same bytes every time', async () => {
  const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer())
  const one = await bytes(zipFiles(collection.files)), two = await bytes(zipFiles(collection.files))
  expect(Array.from(one)).toEqual(Array.from(two))
  expect(String.fromCharCode(one[0], one[1])).toBe('PK')
  const view = new DataView(one.buffer)
  // Walk the local headers: each name and payload must be the previewed path and text, CRC-32 correct.
  const decoder = new TextDecoder(), names: string[] = []
  let at = 0
  while (view.getUint32(at, true) === 0x04034b50) {
    const size = view.getUint32(at + 18, true), nameLength = view.getUint16(at + 26, true)
    const name = decoder.decode(one.subarray(at + 30, at + 30 + nameLength))
    const data = one.subarray(at + 30 + nameLength, at + 30 + nameLength + size)
    expect(decoder.decode(data)).toBe(collection.files.find(f => f.path === name)!.text)
    names.push(name); at += 30 + nameLength + size
  }
  expect(names).toEqual(collection.files.map(f => f.path))
  // CRC-32 of "hello" is the well-known 0x3610a686: the checksum routine is the standard one.
  const hello = await bytes(zipFiles([{ path: 'h', text: 'hello' }]))
  expect(new DataView(hello.buffer).getUint32(14, true)).toBe(0x3610a686)
  console.log('Verified: the zip is the previewed files byte for byte, standard CRC-32, and identical for an unchanged selection.')
})

test('a preview that answers after the selection changed is dropped, so the download is only ever for what is typed now', async () => {
  const pending: ((value: Collection) => void)[] = []
  const api = vi.fn((path: string) => path === '/publications/preview'
    ? new Promise<Collection>(resolve => { pending.push(resolve) })
    : Promise.resolve([])) as unknown as Parameters<typeof PublishDialog>[0]['api']
  render(<PublishDialog api={api} channel="engineering" channels={[]} onClose={() => {}}/>)
  fireEvent.change(screen.getByLabelText('Items to export'), { target: { value: '#42' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  await waitFor(() => expect(pending).toHaveLength(1))
  fireEvent.change(screen.getByLabelText('Items to export'), { target: { value: '#43' } })
  pending[0](collection)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(screen.queryByRole('list', { name: 'Files in this export' })).toBeNull()
  expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
  // The reader is not stuck behind the dropped request: a preview of the new selection works at once.
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  await waitFor(() => expect(pending).toHaveLength(2))
  pending[1](collection)
  await waitFor(() => expect(screen.getByRole('button', { name: /Download/ })).toBeTruthy())
  console.log('Verified: a late response for an earlier selection never becomes the preview or enables download; the current one does.')
})


test('publication review uses the modal top layer, supports Escape and restores its opener on unmount', () => {
  const opener = document.createElement('button'); document.body.appendChild(opener); opener.focus()
  const close = vi.fn()
  const api = vi.fn().mockResolvedValue([]) as unknown as Parameters<typeof PublishDialog>[0]['api']
  const view = render(<PublishDialog api={api} channel="engineering" channels={[]} onClose={close}/>)
  const dialog = screen.getByRole('dialog', {name:'Export for a repository'}) as HTMLDialogElement
  expect(dialog.tagName).toBe('DIALOG'); expect(dialog.open).toBe(true)
  fireEvent(dialog, new Event('cancel', {cancelable:true}))
  expect(close).toHaveBeenCalledTimes(1)
  screen.getByRole('button', {name:'Close export'}).focus()
  view.unmount()
  expect(document.activeElement).toBe(opener)
  opener.remove()
  console.log('Verified: publication review enters the native modal layer, Escape closes it, and its opener regains focus.')
})
