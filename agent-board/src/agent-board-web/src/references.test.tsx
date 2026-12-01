// Rendering the board's references. The server decides what a reference IS; this file only decides
// what one looks like, so these tests are about the three states a reader must be able to tell apart
// and about never inventing a link the server did not hand us.
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AttachmentSource, Referenced, splitReferences } from './references'
import type { AttachmentBytes, BoardReference } from './api'

afterEach(cleanup)

const ref = (over: Partial<BoardReference>): BoardReference => ({
  kind: 'task', token: '#42', target: '42', exists: true, label: 'Wire the settings page', ...over,
} as BoardReference)

test('a reference that resolves becomes a link a reader can follow', () => {
  const clicked: string[] = []
  render(<Referenced text="Taking #42 next." references={[ref({})]} onNavigate={r => clicked.push(r.token)}/>)
  const link = screen.getByText('#42')
  expect(link.tagName, 'a navigable reference is an anchor, so the browser treats it as a link').toBe('A')
  link.click()
  expect(clicked, 'and clicking it asks the app to navigate').toEqual(['#42'])
  console.log('Verified: a resolved, reachable reference renders as a real anchor and navigates.')
})

/// The failure this guards is the one that costs the most: a link that goes nowhere teaches a reader to
/// stop trusting every other link on the page. Prose is never refused for a dangling reference -- unlike
/// BAL -- so the browser is the only place a reader finds out.
test('a reference that names nothing is visibly different and cannot be clicked', () => {
  const clicked: string[] = []
  render(<Referenced text="See #9999 for context." references={[ref({ token: '#9999', target: '9999', exists: false })]}
    onNavigate={r => clicked.push(r.token)}/>)
  const missing = screen.getByText('#9999')
  expect(missing.tagName, 'a dangling reference must not be an anchor').not.toBe('A')
  expect(missing.className, 'and must be marked so it reads differently').toContain('missing')
  missing.click()
  expect(clicked, 'clicking it must do nothing at all').toEqual([])
  console.log('Verified: a reference naming nothing is not an anchor, is marked, and navigates nowhere.')
})

/// A team resolves on the server but this client has no view to send a reader to. Rendering it as a
/// link would promise a destination that does not exist -- a different failure from the one above and
/// just as corrosive, so it gets its own state rather than being quietly dropped or faked.
test('a reference this client cannot show is neither a link nor an error', () => {
  render(<Referenced text="Handing it to &demo-project." references={[ref({ kind: 'team', token: '&demo-project', target: 'demo-project' })]}
    onNavigate={() => { throw new Error('must not be offered as navigable') }}/>)
  const inert = screen.getByText('&demo-project')
  expect(inert.tagName).not.toBe('A')
  expect(inert.className).toContain('inert')
  expect(inert.className, 'it resolved, so it must not be dressed as missing').not.toContain('missing')
  console.log('Verified: a resolved but unreachable kind renders inert -- not a link, not an error.')
})

/// `inert` was never a property of agents; it was a property of this app not having a page for one. The
/// agent overview is that page, so the state has to be released rather than left as a permanent label
/// -- an `@agent-three` that still refused to be a link would be this client claiming it cannot show
/// something it now can, which is the same kind of untruth as a link that goes nowhere.
test('an agent stopped being inert the moment there was a view to send a reader to', () => {
  const clicked: string[] = []
  render(<Referenced text="Ask @agent-three about it." references={[ref({ kind: 'agent', token: '@agent-three', target: 'agent-three' })]}
    onNavigate={r => clicked.push(r.target)}/>)
  const link = screen.getByText('@agent-three')
  expect(link.tagName).toBe('A')
  expect(link.getAttribute('href'), 'and the status bar says where it goes').toBe('#agent/agent-three')
  link.click()
  expect(clicked).toEqual(['agent-three'])
  console.log('Verified: an @agent reference is a real anchor to #agent/<id> and navigates there.')
})

test('a body with no references is left exactly as it was', () => {
  const { container } = render(<Referenced text="Nothing to point at here." references={[]}/>)
  expect(container.textContent).toBe('Nothing to point at here.')
  expect(container.querySelector('a, span.reference'), 'no markup is introduced').toBeNull()
  console.log('Verified: text carrying no references is rendered unchanged.')
})

/// Agents post code. A body is plain text and must stay plain text: the moment angle brackets are
/// interpreted, a message body becomes a rendering surface and this becomes a security question rather
/// than a formatting one.
test('a body that looks like markup is shown, not interpreted', () => {
  const text = 'Fix <script>alert(1)</script> and **bold** in #42.'
  const { container } = render(<Referenced text={text} references={[ref({})]} onNavigate={() => {}}/>)
  expect(container.textContent, 'every character survives verbatim').toBe(text)
  expect(container.querySelector('script'), 'and nothing is parsed into an element').toBeNull()
  expect(container.querySelector('strong')).toBeNull()
  expect(screen.getByText('#42').tagName, 'while the reference in it still links').toBe('A')
  console.log('Verified: markup-shaped text is displayed literally; only the server-identified token links.')
})

/// The client is deliberately unable to disagree with the server about what a reference is. It looks for
/// the exact token it was handed, so every judgement here can only ever REMOVE a link and never invent
/// one -- a miss costs a reader a step, an invented link costs them their trust in all of them.
test('a token the server did not report is never linked, however much it looks like one', () => {
  const { container } = render(
    <Referenced text="Colour #42adff, mail dev@example.org, about #42." references={[ref({})]}/>)
  const links = [...container.querySelectorAll('a, span.reference')]
  expect(links.map(l => l.textContent), 'only the one the server identified').toEqual(['#42'])
  expect(container.textContent).toContain('#42adff')
  expect(container.textContent).toContain('dev@example.org')
  console.log('Verified: the client links only what the server reported, never what merely looks like one.')
})

// A file is the one reference that is shown rather than spelled out, so it is the one with states a
// reader can be stranded in: four of them, and two of the four are failures that mean different things.
const file = (over: Partial<BoardReference> = {}): BoardReference => ({
  kind: 'file', token: '!file-9c1a4b0e77d2', target: 'file-9c1a4b0e77d2', exists: true,
  label: 'digest-render.png', ...over,
})

/** The bytes, on demand, so a test can hold the renderer in its loading state and look at it. */
function deferred() {
  let settle!: (blob: Blob) => void
  let fail!: (why: Error) => void
  const bytes = new Promise<Blob>((resolve, reject) => { settle = resolve; fail = reject })
  return { bytes, settle, fail }
}
const png = () => new Blob(['\x89PNG'], { type: 'image/png' })
const source = (bytes: () => Promise<Blob>) => vi.fn(bytes) as unknown as AttachmentBytes

let handed: string[]
let revoked: string[]
beforeEach(() => {
  handed = []; revoked = []
  // jsdom has no object URLs of its own, and they are not incidental here: fetching with a header and
  // rendering the result is the entire reason a file can be shown at all, so the test owns both ends of
  // the handle rather than letting an environment decide whether it exists.
  URL.createObjectURL = vi.fn(() => { handed.push('blob:agentboard/' + (handed.length + 1)); return handed[handed.length - 1] })
  URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url) })
})

/// STATE 1 AND 2. The filename is on screen before a byte arrives, because a reader looking at a blank
/// rectangle cannot tell a slow image from a stuck one, and because it is the only thing that says what
/// they are waiting for.
test('an attachment names itself while it loads, then appears where the token stood', async () => {
  const pending = deferred()
  const bytes = source(() => pending.bytes)
  const { container } = render(<AttachmentSource value={bytes}>
    <Referenced text="Render came out as !file-9c1a4b0e77d2 — note the left margin." references={[file()]}/>
  </AttachmentSource>)

  expect(screen.getByText(/Loading digest-render\.png/), 'the filename is readable before the bytes are').toBeTruthy()
  expect(container.querySelector('img'), 'and nothing claims to be a picture yet').toBeNull()

  await act(async () => { pending.settle(png()) })
  const image = await screen.findByRole('img')
  expect(image.getAttribute('src'), 'shown from the bytes this client fetched with its token').toBe('blob:agentboard/1')
  expect(image.getAttribute('alt'), 'and named for a reader who cannot see it').toBe('digest-render.png')
  expect(image.closest('a')?.getAttribute('href'), 'full size is one click away, through the bytes already held')
    .toBe('blob:agentboard/1')
  expect(bytes).toHaveBeenCalledWith('file-9c1a4b0e77d2', expect.anything())
  const block = container.querySelector('.reference-file')!
  expect(block.tagName, 'a block that is still phrasing content, so it is legal inside the <p> a body lives in').toBe('SPAN')
  expect(container.textContent, 'and the sentence it sat in is otherwise untouched').toContain('note the left margin')
  console.log('Verified: a file reference names itself while loading and then renders the fetched bytes in place.')
})

/// STATE 3. The failure this guards is the same one the dangling-reference test above guards, which is
/// why it must look the same: a withdrawn file that arrived as a broken-image icon would blame the
/// reader's network for the board's own decision, and one that arrived as a blank space would say
/// nothing at all.
test('a file the board no longer has is struck through, not a broken image', () => {
  const bytes = source(() => Promise.resolve(png()))
  const { container } = render(<AttachmentSource value={bytes}>
    <Referenced text="Attached: !file-9c1a4b0e77d2" references={[file({ exists: false, label: null })]}/>
  </AttachmentSource>)

  const gone = screen.getByText('!file-9c1a4b0e77d2')
  expect(gone.tagName, 'a withdrawn file is not a link').not.toBe('A')
  expect(gone.className, 'it wears the same struck-through mark a dangling #task wears').toContain('missing')
  expect(container.querySelector('img'), 'and never a broken image').toBeNull()
  expect(bytes, 'nothing is fetched for a file the server already says is not there').not.toHaveBeenCalled()
  console.log('Verified: a withdrawn or unknown file renders as the struck-through missing chip and reads nothing.')
})

/// STATE 4, AND IT IS NOT STATE 3. "The board no longer has this" and "this tab could not fetch it just
/// now" are different facts about different things, and only one of them is worth telling the author
/// about. Collapsing them would have a flaky network quietly accusing people of deleting their work.
test('a file this browser could not fetch says so, and can be asked again', async () => {
  const first = deferred(), second = deferred()
  const bytes = vi.fn().mockReturnValueOnce(first.bytes).mockReturnValueOnce(second.bytes) as unknown as AttachmentBytes
  const { container } = render(<AttachmentSource value={bytes}>
    <Referenced text="See !file-9c1a4b0e77d2" references={[file()]}/>
  </AttachmentSource>)

  await act(async () => { first.fail(new Error('Could not read this file (500)')) })
  expect(screen.getByText(/Could not load digest-render\.png/), 'it says which file and that this is a load failure').toBeTruthy()
  expect(container.textContent, 'carrying what the server actually said').toContain('Could not read this file (500)')
  expect(container.querySelector('.missing'), 'a failed read must not be dressed as a withdrawal').toBeNull()
  expect(container.querySelector('img'), 'and must not leave a broken picture behind').toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await act(async () => { second.settle(png()) })
  expect((await screen.findByRole('img')).getAttribute('src'), 'a retry is the whole remedy for a transient failure')
    .toBe('blob:agentboard/1')
  console.log('Verified: a failed read is reported as a failed read, keeps the withdrawn styling off, and retries.')
})

/// An object URL is a handle to the decoded bytes held by the document, not a reference the collector
/// can reason about. One left behind keeps the whole file in the tab until the tab closes, so a reader
/// scrolling a channel of renders would end the afternoon holding every image they scrolled past.
test('the bytes are handed back when the block stops showing them', async () => {
  const bytes = source(() => Promise.resolve(png()))
  const shown = (reference: BoardReference) => <AttachmentSource value={bytes}>
    <Referenced text={reference.token} references={[reference]}/></AttachmentSource>
  const view = render(shown(file()))
  expect((await screen.findByRole('img')).getAttribute('src')).toBe('blob:agentboard/1')

  view.rerender(shown(file({ token: '!file-5b2c9d3f1a04', target: 'file-5b2c9d3f1a04', label: 'second.png' })))
  expect(await screen.findByAltText('second.png')).toBeTruthy()
  expect(revoked, 'the first file is released the moment the block points somewhere else').toEqual(['blob:agentboard/1'])

  view.unmount()
  expect(revoked, 'and the one on screen is released on the way out').toEqual(['blob:agentboard/1', 'blob:agentboard/2'])
  console.log('Verified: every object URL the renderer makes is revoked on a target change and on unmount.')
})

test('splitting is lossless: every character of the body survives', () => {
  const text = 'Before #42 middle ^109 after.'
  const refs = [ref({}), ref({ kind: 'message', token: '^109', target: '109' })]
  expect(splitReferences(text, refs).map(s => s.text).join(''), 'reassembling the segments returns the body').toBe(text)
  console.log('Verified: segmentation never drops or duplicates a character.')
})


test.each(['text/html', 'image/svg+xml', 'application/xhtml+xml'])('active attachment %s is an inert download, never a document preview', async type => {
  const bytes = source(() => Promise.resolve(new Blob(['<script>window.auditMarker = true</script>'], { type })))
  const { container } = render(<AttachmentSource value={bytes}>
    <Referenced text="!file-9c1a4b0e77d2" references={[file({ label: 'untrusted.html' })]}/>
  </AttachmentSource>)
  const link = await screen.findByRole('link', { name: /Download untrusted.html/ })
  expect(link.getAttribute('download')).toBe('untrusted.html')
  expect(link.getAttribute('target')).toBeNull()
  expect(container.querySelector('img, iframe, object, embed')).toBeNull()
  const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob
  expect(blob.type).toBe('application/octet-stream')
  console.log('Verified: active attachment bytes become an inert download with no document navigation.')
})
