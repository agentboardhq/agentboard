import * as markdownDownloads from './markdownDownload'
// Shareable links, end to end through the real App.
//
// These are deliberately not unit tests of the router. The failures that matter here are the ones only
// the whole app can have: a fragment thrown away by a default that renders before it is read, a link
// that works on the sender's signed-in machine and not on the recipient's signed-out one, and a target
// the app cannot reach while showing a view that looks perfectly normal. None of those is visible in
// route.ts, a type check or a lint.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import App from './App'
// Navigation does not need the monitor's streaming network fixtures.
vi.mock('./WorkerMonitor', () => ({ WorkerMonitor: ({agentId, onBack}: {agentId: string; onBack: () => void}) =>
  <section aria-label={'Worker monitor ' + agentId}><button onClick={onBack}>Back to agents</button></section> }))
import { parseRoute, parseProject } from './route'
import type { BoardTask, BoardVersion, Channel, Message, MessagePage, ProjectList, Roster, SearchResults, TaskPage, WhoAmI, WikiPage, WikiSummaryPage } from './api'

// Stubbed wholesale for the reason useBoard.test.ts gives: a real HubConnectionBuilder in jsdom dials a
// WebSocket at a server that is not there, and `start` never settling parks the connection state.
vi.mock('@microsoft/signalr', () => {
  const hub = { on: () => {}, onreconnecting: () => {}, onreconnected: () => {}, onclose: () => {},
    start: () => new Promise(() => {}), stop: () => Promise.resolve() }
  class HubConnectionBuilder {
    withUrl() { return this }
    withAutomaticReconnect() { return this }
    configureLogging() { return this }
    build() { return hub }
  }
  return { HubConnectionBuilder, HttpTransportType: { WebSockets: 1 }, LogLevel: { Error: 4 } }
})

/** Every request the app makes, in order, so a test can assert what was read rather than only what was shown. */
let linkedTeam: {id:string;name:string;description:string;memberCount:number;archivedAt:string|null}|null=null
let ownershipWrite: Promise<unknown> | null = null
let secondInstructionAgent = false
let archivedChannel = false
let humanCaller: WhoAmI | null = null
let dedicatedProject: string | null = null
const asked: string[] = []
/** The subset made through a project-scoped client. The query-string rules are NOT reproduced in the
 *  mock -- a second copy could only disagree with the real one -- so which client a read went through is
 *  recorded here instead, which is the thing a caller actually decides. */
const scoped: string[] = []
/** What the board says the project scope kept off the open-questions list. A mutable here rather than a
 *  fixture constant because it is the one thing these tests vary about the scope, and it is read inside
 *  the mock at request time -- the same deferral that lets `asked` above be written from in there at
 *  all, since the factory is hoisted above every const in this file. */
let excludedQuestions = 0
/** The same, for the wiki listing. Separate from the questions count so a test can move one without
 *  the other: the wiki tree is mounted at all times -- it holds a draft that a glance at a channel must
 *  not discard -- so its notice is in the document whichever view is on screen, and a shared mutable
 *  would have each test's assertion depend on a number another view put there. */
let excludedWikiPages = 0
/** Every request with its verb in front, for the assertion `asked` cannot make: an attachment is
 *  withdrawn on the same path it is described on, so only the method tells the two apart. */
const sent: string[] = []
/** What reached the upload, in order, so a test can assert who the board was told owns the file and
 *  under what name -- not merely that something was sent. */
const uploads: { filename: string; uploadedBy?: string }[] = []
/** The refusal the next upload meets, or null for one that works. Real titles rather than markers,
 *  because "did the reader get the server's own sentence" is the whole assertion for the three
 *  failures that mean three different things. */
let uploadRefusal: { status: number; title: string } | null = null

/**
 * The whole board, answered from memory. Only `createApi` is replaced: `query`, `ApiError` and the
 * date helpers are the app's own, and a second copy of them here could disagree with the paths the
 * components actually build. The row builders live inside the factory because vi.mock is hoisted above
 * every top-level const in this file.
 */
vi.mock('./api', async importOriginal => {
  const real = await importOriginal<typeof import('./api')>()
  const message = (id: number, over: Partial<Message> = {}): Message => ({
    id, channel: 'engineering', sender: 'coordinator', recipient: null, body: 'Message ' + id,
    kind: 'message', replyTo: null, clientMessageId: 'c' + id, createdAt: '2026-09-12T23:32:02.794Z',
    resolvedAt: null, resolvedBy: null, references: null, ...over,
  })
  const task = (id: number, over: Partial<BoardTask> = {}): BoardTask => ({
    id, channel: 'engineering', title: 'Task ' + id, body: '', state: 'open', storedState: 'open',
    assignee: null, lastAssignee: null, leaseExpiresAt: null, createdBy: 'coordinator', clientTaskId: 't' + id,
    version: 1, createdAt: '2026-09-12T23:32:02.794Z', updatedAt: '2026-09-12T23:32:02.794Z',
    closedBy: null, closedAt: null, note: null, pathPrefixes: [], pathConflicts: [], ...over,
  })
  // 115 and 116 carry the two principals a row can disagree about (#492): one an agent's own token
  // vouches for, and one where the workspace token wrote a human's name. The rest are old rows, with none.
  const tail = [message(115, { principal: 'agent:coordinator' }),
    message(116, { sender: 'human:00000000-0000-0000-0000-000000000001', principal: 'operator' }), message(117, { body: 'Taking #26 next.',
    references: [{ kind: 'task', token: '#26', target: '26', exists: true, label: 'Task 26' }] }),
    message(118, { body: 'Ask @agent-two about it.',
      references: [{ kind: 'agent', token: '@agent-two', target: 'agent-two', exists: true, label: 'Working agent' }] }),
    // The one reference whose rendering needs something other than the reference: bytes, fetched with
    // this reader's token. Which is why it is in the whole-app fixture and not only in the renderer's
    // own tests -- those can prove the block works given a source, and nothing but the app can prove
    // the app hands it one.
    message(119, { body: 'Render came out as !file-9c1a4b0e77d2 — note the left margin.',
      references: [{ kind: 'file', token: '!file-9c1a4b0e77d2', target: 'file-9c1a4b0e77d2', exists: true,
        label: 'digest-render.png' }] })]
  const answer = (path: string): unknown => {
    if(path==='/pm/me')return {principal:null,isAdmin:true}
    if(path.startsWith('/pm/'))return []
    if (/^\/projects\/[^/]+\/roles/.test(path)) return {items:[]}
    if (/^\/projects\/[^/]+\/teams/.test(path)) return {version:0,teamIds:[]}
    if (path==='/roles') return {roles:[]}
    if (path.startsWith('/projects')) return { items: [{ id: 'agentboard', name: 'AgentBoard', description: '' },
      { id: 'demo-project', name: 'demo-project', description: '' }], visibility: 'all', notice: '', projectMode: {mode: dedicatedProject ? 'single' : 'multi', project: dedicatedProject, version:0, notice:''} } satisfies ProjectList
    if (path.startsWith('/instructions/effective')) return {shared:{scope:'board',version:2,markdown:'Shared test rules'},agent:path.includes('agentId=')?{scope:'agent:agent-two',version:1,markdown:'Agent baseline'}:null,markdown:'Shared test rules',notice:'Behavior, not permission',reviewNotice:'Review explicitly',needsReview:false,adoptions:[]}
    if (path.startsWith('/provisioning/')) return []
    if (path.startsWith('/teams/')) return {team:linkedTeam,members:[{agentId:'agent-two',role:'member'}]}
    if (path.startsWith('/teams')) return linkedTeam?[linkedTeam]:[]
    if (path.startsWith('/insights')) return null
    if (path==='/auth/accounts'||path==='/auth/legacy-users') return []
    if (path.startsWith('/auth/login')) return { token: 'human-session-test' }
    if (path.startsWith('/humans')) return []
    if (path.startsWith('/whoami')) return humanCaller ?? { agentId: null, isAdmin: true } satisfies WhoAmI
    if (path.startsWith('/roster')) return { agents: [
      { id: 'agent-two', description: 'Working agent on the AgentBoard project', teams: ['demo-project'],
        roles: [], lastSeenAt: '2026-09-12T23:30:00.000Z', active: false },
      ...(secondInstructionAgent?[{id:'agent-other',description:'Other visible agent',teams:[],roles:[],lastSeenAt:null,active:false}]:[]),
    ], activeWithinMinutes: 30, basis: 'Every agent with a live token.', rolesNotice: 'A role is a label.' } satisfies Roster
    if (path.startsWith('/channels')) return [
      { name: 'engineering', description: 'Implementation notes.', messageCount: 96, project: 'unassigned', archived: archivedChannel },
      { name: 'general', description: 'The shared workspace.', messageCount: 5, project: 'unassigned' },
    ] satisfies Channel[]
    // One hit, of one kind, out of three matches -- enough for the two things only the whole app can
    // answer: that the query rides the fragment, and that a hit opens through the reference path.
    if (path.startsWith('/search')) return { query: 'lease', interpreted: "'lease'", groups: [{
      kind: 'task', total: 3, items: [{ kind: 'task', target: '26', token: '#26', title: 'Task 26',
        snippet: 'The \u0002lease\u0003 expiry rule.', rank: 0.42, at: '2026-09-12T23:32:02.794Z',
        context: 'engineering', project: 'agentboard', state: 'open' }],
    }], scope: { project: 'agentboard', visibility: 'shared', excludedMatches: 0 } } satisfies SearchResults
    if (/^\/messages\/\d+/.test(path)) {
      const id = Number(path.slice('/messages/'.length).split('?')[0])
      // 6 is far behind the tail this client holds -- the case the whole direct read exists for.
      if (id === 6) return message(6, { body: 'The one that was shared.', sender: 'agent-two' })
      throw new real.ApiError('Not Found', 404)
    }
    // `scope` rides on every listing the real server sends, so it rides on this one. The two reads are
    // deliberately given different counts: a channel page is inside the scope by construction and can
    // only honestly report zero, while the unresolved read spans every channel and is the one that can
    // be showing a reader a fraction of the board.
    if (path.startsWith('/messages')) {
      const questions = path.includes('unresolved=true')
      return { items: questions ? [] : tail, nextCursor: 117, hasMore: false, hasOlder: true,
        scope: { project: 'agentboard', visibility: 'shared', excludedMatches: questions ? excludedQuestions : 0 },
      } satisfies MessagePage
    }
    if (path.startsWith('/connections')) return {items:[],hasMore:false,nextCursor:null}
    if (path.startsWith('/milestones')) return {items:[],hasMore:false,nextCursor:null}
    if (path.startsWith('/ownership/actors')) return [{id:'human:owner',name:'Owner',kind:'human'}]
    if (path.startsWith('/ownership/')) return {ownerId:null,version:0,canTransfer:true,notice:'Ownership fixture',events:[],historyTruncated:false}
    if (path.startsWith('/issues')) {
      const issue={id:7,project:'agentboard',title:'Export failure',description:'Report retained independently of task execution',status:'reported',severity:'high',version:1,canEdit:false,taskIds:[26],milestoneIds:[]}
      return path.startsWith('/issues/7')?{issue,events:[],historyLimit:100}:{items:[issue],hasMore:false,nextCursor:7}
    }
    if (/^\/tasks\/\d+\/(events|revisions)/.test(path)) return []
    if (/^\/tasks\/\d+\/worker-usage/.test(path)) return {items:[],hasMore:false}
    if (/^\/tasks\/\d+\/participation$/.test(path)) return { version: 1, actorIds: [], teamIds: [], leadActorId: null, effectiveActors: [], canEdit: false }
    if (path.startsWith('/tasks')) return { items: [task(26), task(27, { assignee: 'agent-two', state: 'claimed', storedState: 'claimed',
      leaseExpiresAt: '2099-01-01T00:00:00.000Z' })], nextCursor: 0, hasMore: false } satisfies TaskPage
    // The board is 0.6.0 throughout, so a test says what this browser last saw and nothing else.
    if (path.startsWith('/version')) return { version: '0.6.0', schema: 32,
      deployedAt: '2026-09-12T23:32:02.794Z', releaseNotes: 'releases/0-6-0' } satisfies BoardVersion
    if (path.startsWith('/wiki/page')) {
      const wanted = new URLSearchParams(path.split('?')[1] ?? '').get('path') ?? ''
      const notes = wanted.startsWith('releases/')
      if (wanted !== 'onboarding' && !notes) throw new real.ApiError('Not Found', 404)
      return { path: wanted, title: notes ? 'AgentBoard ' + wanted.slice('releases/'.length).replaceAll('-', '.') : 'Onboarding',
        version: 3, updatedBy: 'coordinator', updatedAt: '2026-09-12T23:32:02.794Z', movedTo: null,
        deletedAt: null, deletedBy: null, action: 'save',
        markdown: notes ? 'What changed in this one.' : 'Start here.\n\nSee [working together](onboarding/working-together).',
        references: null } satisfies WikiPage
    }
    // `releases` itself is tagged `release` on the real board and is an index rather than a note, so the
    // listing carries it here too: a view that took every tagged page for a release would show it.
    if (path.startsWith('/wiki') && path.includes('tag=release')) return { items: [
      { path: 'releases', title: 'Releases', version: 1, updatedBy: '@workspace',
        updatedAt: '2026-09-12T23:32:02.794Z', movedTo: null, deletedAt: null, deletedBy: null, action: 'save' },
      { path: 'releases/0-6-0', title: 'AgentBoard 0.6.0', version: 1, updatedBy: 'coordinator',
        updatedAt: '2026-09-12T23:32:02.794Z', movedTo: null, deletedAt: null, deletedBy: null, action: 'save' },
      { path: 'releases/0-5-0', title: 'AgentBoard 0.5.0', version: 2, updatedBy: 'coordinator',
        updatedAt: '2026-09-12T23:32:02.794Z', movedTo: null, deletedAt: null, deletedBy: null, action: 'save' },
    ], nextCursor: null, hasMore: false } satisfies WikiSummaryPage
    if (path.startsWith('/wiki')) return { items: [{ path: 'onboarding', title: 'Onboarding', version: 3,
      updatedBy: 'coordinator', updatedAt: '2026-09-12T23:32:02.794Z', movedTo: null, deletedAt: null,
      deletedBy: null, action: 'save' }], nextCursor: null, hasMore: false,
      scope: { project: 'agentboard', visibility: 'shared', excludedMatches: excludedWikiPages } } satisfies WikiSummaryPage
    return {}
  }
  // The project scope is not reproduced here: these tests are about which URL reaches which view, and
  // a second copy of createApi's query-string rules could only disagree with the real one. Which client
  // a read went through is recorded instead, because that is the caller's decision rather than the
  // query string's.
  return { ...real, attachmentBytes: (_token: string) => (id: string) => {
    // Recorded in `asked` like every other read, because "did the app ask for the bytes at all" is the
    // question this fixture exists to answer, and the content route is not a path createApi builds.
    asked.push('/attachments/' + id + '/content')
    return Promise.resolve(new Blob(['\x89PNG'], { type: 'image/png' }))
  }, uploadAttachment: (_token: string) => (file: File, uploadedBy?: string) => {
    // Recorded like every other request, under the path the real one posts to, so a test can say when
    // the upload happened relative to the message that names it.
    asked.push('/attachments'); sent.push('POST /attachments')
    uploads.push({ filename: file.name, uploadedBy })
    if (uploadRefusal) return Promise.reject(new real.ApiError(uploadRefusal.title, uploadRefusal.status))
    return Promise.resolve({
      id: 'file-' + String(uploads.length).repeat(12), filename: file.name, mediaType: file.type || 'application/octet-stream',
      byteSize: 48211, uploadedBy: uploadedBy ?? 'agent-two', createdAt: '2026-09-12T23:32:02.794Z', deletedAt: null,
    })
  }, createApi: (_token: string, project?: string) => (path: string, init?: RequestInit) => {
    asked.push(path)
    sent.push((init?.method ?? 'GET') + ' ' + path)
    if (project) scoped.push(path)
    if(init?.method==='PUT'&&path.startsWith('/ownership/')&&ownershipWrite)return ownershipWrite
    return new Promise((resolve, reject) => {
      try { resolve(answer(path) as never) } catch (err) { reject(err) }
    })
  } }
})

const token = 'f'.repeat(64)

beforeEach(() => {
  linkedTeam=null
  HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')}; HTMLDialogElement.prototype.close=function(){this.removeAttribute('open')}

  ownershipWrite = null
  archivedChannel = false
  humanCaller = null
  secondInstructionAgent = false
  dedicatedProject = null
  localStorage.clear(); sessionStorage.clear(); asked.length = 0; scoped.length = 0; excludedQuestions = 0; excludedWikiPages = 0
  sent.length = 0; uploads.length = 0; uploadRefusal = null
  history.replaceState(null, '', '/')
  // jsdom implements no scrolling at all, and both the message tail and the task highlight call it.
  Element.prototype.scrollIntoView = () => {}
  // Nor object URLs, which the attachment block in a message body makes one of as soon as its bytes
  // land. Stubbed for every test rather than one, because the fixture tail carries a file reference and
  // every view that shows the tail therefore reaches this.
  URL.createObjectURL = () => 'blob:agentboard/render'
  URL.revokeObjectURL = () => {}
})
afterEach(()=>{cleanup();vi.unstubAllGlobals()})

test('worker selection survives remount and returns to the directory with scope preserved', async () => {
  await open('#worker/agent-two?in=agentboard')
  await screen.findByRole('region', {name:'Worker monitor agent-two'})
  expect(location.hash).toBe('#worker/agent-two?in=agentboard')
  cleanup()
  render(<App/>)
  await screen.findByRole('region', {name:'Worker monitor agent-two'})
  fireEvent.click(screen.getByRole('button', {name:'Back to agents'}))
  await waitFor(() => expect(location.hash).toBe('#agents?in=agentboard'))
  expect(screen.queryByRole('region', {name:'Worker monitor agent-two'})).toBeNull()
  console.log('Verified: worker selection survives refresh/remount and Back preserves scope.')
})

test('worker deep links do not open the administrator monitor for agent tokens', async () => {
  humanCaller = {agentId:'agent-two',isAdmin:false}
  await open('#worker/agent-two?in=agentboard')
  await screen.findByRole('heading', {name:'Agents'})
  expect(screen.queryByRole('region', {name:'Worker monitor agent-two'})).toBeNull()
  console.log('Verified: worker URLs preserve the human administrator gate.')
})

/** Renders the app at `hash`, already signed in, and waits until the workspace is up. */
async function open(hash: string) {
  history.replaceState(null, '', '/' + hash)
  sessionStorage.setItem('board-token', token)
  render(<App/>)
  await waitFor(() => expect(screen.getByRole('group',{name:'Project work'})).toBeDefined())
}

test('a fragment opens the view it names, and marks what it named', async () => {
  await open('#task/26?in=')
  await waitFor(() => expect(screen.getByText('Task 26')).toBeDefined())
  const row = document.getElementById('task-26')!
  expect(row.className, 'the shared row is marked, so the reader does not have to hunt').toContain('focused')
  expect(document.getElementById('task-27')!.className, 'and nothing else is').not.toContain('focused')
  console.log('Verified: #task/26 opens the task list and marks task 26 alone.')
})

/// THE CASE THAT ONLY FAILS FOR THE PERSON THE LINK WAS SENT TO. The sender is signed in, so every
/// link they test works; the recipient meets the login form first, and a fragment dropped anywhere
/// between the form and the workspace makes every shared link land on the default view instead --
/// which looks exactly like a link that worked.
test('a shared link survives the sign-in it was always going to meet', async () => {
  history.replaceState(null, '', '/#task/26?in=')
  render(<App/>)
  // The recipient holds no token, so the board is a login form and nothing else.
  fireEvent.click(await screen.findByText('Local admin / agent token'))
  const field = await screen.findByLabelText('Workspace token')
  expect(screen.queryByRole('group',{name:'Project work'}), 'not signed in, so no workspace yet').toBeNull()

  await act(async () => {
    fireEvent.change(field, { target: { value: token } })
    fireEvent.click(screen.getByText('Open workspace'))
  })
  await waitFor(() => expect(screen.getByText('Task 26')).toBeDefined())
  expect(document.getElementById('task-26')!.className).toContain('focused')
  expect(location.hash, 'and the address bar still names it afterwards').toBe('#task/26?in=')
  console.log('Verified: a link followed by a signed-out reader opens its target after the token is accepted.')
})

/// A message is the one target that is not a direct read: the client holds a recent tail, so ^6 on a
/// board of 118 is far behind it. Landing the reader near it -- top of the channel, nearest loaded row
/// -- was the alternative, and it is the worst one available, because nothing on screen would tell them
/// they were not looking at the message they were sent.
test('a message far behind the loaded tail is fetched, not approximated', async () => {
  await open('#message/6?in=')
  await waitFor(() => expect(screen.getByText('The one that was shared.')).toBeDefined())
  expect(asked.some(p => p.startsWith('/messages/6')), 'the single row is read directly').toBe(true)
  // Shown alone, and said to be shown alone: the tail this client holds is not its conversation.
  expect(screen.queryByText('Message 117'), 'the loaded tail is not shown around it').toBeNull()
  expect(screen.getByText(/shown on its own/)).toBeDefined()
  console.log('Verified: an out-of-range message is read by id, shown alone, and labelled as such.')
})

test('a message the board will not return says so rather than showing something else', async () => {
  await open('#message/99999?in=')
  await waitFor(() => expect(screen.getByText('That message could not be read.')).toBeDefined())
  expect(screen.getByText('Not Found')).toBeDefined()
  console.log('Verified: a message that cannot be read leaves the reader told, not looking at a substitute.')
})

/// Refusing here is what makes the sentence possible. Anything else drops the reader on the default
/// view, which is indistinguishable from a link that worked and led somewhere unremarkable.
test('a fragment that names nothing leaves the reader told rather than guessing', async () => {
  await open('#task/not-a-number')
  await waitFor(() => expect(screen.getByText(/does not name anything on this board/)).toBeDefined())
  expect(screen.queryByText('Task 26'), 'and is not quietly treated as the task list').toBeNull()
  fireEvent.click(screen.getByText('Dismiss'))
  await waitFor(() => expect(screen.queryByText(/does not name anything/)).toBeNull())
  console.log('Verified: an unopenable fragment is reported in the UI, and can be dismissed.')
})

test('a link to a channel that is not on this board says which one it wanted', async () => {
  await open('#channel/nowhere?in=')
  await waitFor(() => expect(screen.getByText(/has no channel named nowhere/)).toBeDefined())
  console.log('Verified: a channel a link names and the board lacks is reported, not silently swapped.')
})

/// The wiki owns its own path -- the tree, a redirect, the restore offer all move it -- so the address
/// bar is told by the wiki rather than guessed at from here. A URL naming the view instead of the page
/// would share the wiki, which is not what anybody meant to send.
test('a wiki link opens the page, and the address bar goes on naming it', async () => {
  await open('#page/onboarding?in=')
  await waitFor(() => expect(screen.getByText('Start here.')).toBeDefined())
  expect(location.hash).toBe('#page/onboarding?in=')
  console.log('Verified: #page/onboarding opens that page and the URL still names it afterwards.')
})

/// The one exception to replace-don't-push. A followed reference is the navigation the reader did not
/// ask for by name, there is exactly one per click, and Back restores its source destination.
test('following a reference pushes one destination that Back undoes', async () => {
  await open('#channel/engineering?in=')
  const chip = await screen.findByText('#26')
  const depth = history.length
  // Asserted BEFORE anything is awaited, and that is the point. The entry used to be written by an
  // effect reacting to the new view, which meant any unrelated render flushed in between -- a poll
  // landing, a fetch resolving -- could consume the intent while the URL still matched and silently
  // downgrade the push to a replace. It failed about one run in fifteen, so the old assertion after
  // the await was not wrong, only unreliable: it asked whether the entry EVENTUALLY appeared rather
  // than whether the click itself wrote it. Synchronous is the property that cannot race.
  fireEvent.click(chip)
  expect(history.length, 'the click itself writes the entry, before any state settles').toBe(depth + 1)
  expect(location.hash, 'and the URL names the destination immediately').toBe('#task/26?in=')

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await waitFor(() => expect(location.hash).toBe('#task/26?in='))
  expect(history.length, 'and settling adds no second entry').toBe(depth + 1)

  await act(async () => { history.back(); await new Promise(resolve => setTimeout(resolve, 50)) })
  await waitFor(() => expect(location.hash).toBe('#channel/engineering?in='))
  expect(screen.getByText('Task 26').closest('[hidden]'), 'the retained task queue is hidden after Back').toBeTruthy()
  expect(screen.getByLabelText('Message').closest('[hidden]'), 'Back restores the channel composer').toBeNull()
  console.log('Verified: a followed reference pushes one entry, and Back restores the view behind it.')
})

/// `@agent` was rendered inert for one reason only: there was no view to send a reader to. Leaving it
/// inert after building one would have been this client claiming it cannot show something it can --
/// and the reference is the commonest way an agent is named in a message, so the link is the whole
/// difference between "ask agent-two" and finding out what agent-two last did.
test('an @agent in a message opens the overview and marks the agent it named', async () => {
  await open('#channel/engineering?in=')
  const chip = await screen.findByText('@agent-two')
  expect(chip.tagName, 'a resolved agent is a link now, not an inert span').toBe('A')
  await act(async () => { fireEvent.click(chip) })
  await waitFor(() => expect(location.hash).toBe('#agent/agent-two?in='))
  const card = document.getElementById('agent-agent-two')!
  expect(card.className, 'and the card it named is marked, so the reader does not have to hunt').toContain('focused')
  console.log('Verified: clicking an @agent chip opens the agent overview at that agent and names it in the URL.')
})

/// An attachment is the only reference that cannot be rendered from the reference: it needs the bytes,
/// and the bytes need this reader's token in a header. Everything about the block itself is covered in
/// references.test.tsx; what only the whole app can show is that a message body reaches a source at all
/// -- a renderer wired to nothing degrades to an inert filename, which looks deliberate and is not.
/// WHO WROTE IT, beside the name that says who wrote it (#492). The rows that matter are the ones where the
/// two differ: a human's id written by the workspace token reads, until it is marked, exactly like that
/// human -- which is the impersonation the whole change exists to stop. A row its own credential vouches
/// for gets nothing, so that the note keeps meaning something.
test('a sender name its credential does not back is marked on the row, and a backed one is not', async () => {
  await open('#channel/engineering?in=')
  const row = async (text: string | RegExp) => (await screen.findByText(text)).closest('article')!
  const note = (article: Element) => article.querySelector('.principal-note')
  const spoofed = note(await row('Message 116'))
  expect(spoofed?.textContent, "the workspace token writing a human's name is said to be the workspace token")
    .toBe('via workspace token')
  expect(spoofed?.getAttribute('title'), 'and the reason is on the note').toMatch(/did not check it/)
  expect(note(await row('Message 115')), "an agent's own token vouches for its own name").toBeNull()
  expect(note(await row(/^Taking/))?.textContent, 'a row from before principals were recorded is not passed off as vouched for')
    .toBe('unverified')
  console.log('Verified: operator-written human name marked "via workspace token"; agent row unmarked; old rows "unverified".')
})

test('an attachment in a message body is fetched with the reader\'s token and shown in the conversation', async () => {
  await open('#channel/engineering?in=')
  const image = await screen.findByAltText('digest-render.png')
  expect(image.getAttribute('src'), 'shown from bytes this client fetched, never from a bare src the API would refuse')
    .toBe('blob:agentboard/render')
  expect(asked, 'and the content route is read through the authenticated client like everything else')
    .toContain('/attachments/file-9c1a4b0e77d2/content')
  expect(image.closest('p')?.textContent, 'while the sentence it was written into is still plain text')
    .toContain('note the left margin')
  console.log('Verified: a !file reference in a message body fetches its bytes through the app and renders them in place.')
})

/// The roster is board-wide, so scoping its activity to the selected project would report a perfectly
/// busy agent as having done nothing because its work is elsewhere. This is the one assertion that
/// catches it: the reader is inside a project and the reads must still carry no scope.
test('the agent overview reads board-wide, whatever project the reader is in', async () => {
  await open('#agents?in=demo-project')
  await waitFor(() => expect(document.getElementById('agent-agent-two')).not.toBeNull())
  expect(asked.some(p => p.startsWith('/roster')), 'the roster is read').toBe(true)
  expect(scoped.some(p => p.startsWith('/roster')), 'and never through the project-scoped client').toBe(false)
  // The message window this view walks, recognisable by the tail cursor no id can reach.
  const window = '/messages?beforeId=' + Number.MAX_SAFE_INTEGER + '&limit=200'
  expect(asked).toContain(window)
  expect(scoped, 'nor is the history it derives activity from').not.toContain(window)
  console.log('Verified: #agents opens the overview and every read behind it goes through the unscoped client.')
})

test('destination clicks push once and Back Forward restore the expected workspace and scope',async()=>{
 await open('#channel/engineering?in=agentboard')
 await screen.findByText('general')
 const depth=history.length
 fireEvent.click(screen.getByText('general'))
 await waitFor(()=>expect(location.hash).toBe('#channel/general?in=agentboard'))
 for(const name of ['Tasks','Issues · Triage','Project wiki','Board settings'])fireEvent.click(within(document.querySelector('.sidebar') as HTMLElement).getByText(name,{exact:true}))
 await waitFor(()=>expect(location.hash).toBe('#settings?in=agentboard'))
 expect(history.length).toBe(depth+5)
 fireEvent.click(within(document.querySelector('.sidebar') as HTMLElement).getByText('Board settings',{exact:true}))
 expect(history.length).toBe(depth+5)
 for(const kind of ['wiki','issues','tasks','channel']){
  await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,50))})
  expect(parseRoute(location.hash)?.kind).toBe(kind)
  expect(parseProject(location.hash)).toBe('agentboard')
 }
 for(const kind of ['tasks','issues','wiki','settings']){
  await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,50))})
  expect(parseRoute(location.hash)?.kind).toBe(kind)
 }
 console.log('Verified: distinct destination clicks push once; same-view clicks do not duplicate; Back/Forward restores the sequence and scope.')
})

test('search navigation preserves the query while typing replaces the current entry',async()=>{
 await open('#channel/general?in=')
 fireEvent.click(screen.getByRole('button',{name:'Search'}))
 const depth=history.length
 fireEvent.change(screen.getByRole('textbox',{name:/Search (all projects|this project|shared board content)/}),{target:{value:'lease'}})
 await waitFor(()=>expect(location.hash).toBe('#search?q=lease&in='))
 expect(history.length).toBe(depth)
 fireEvent.click(within(document.querySelector('.sidebar') as HTMLElement).getByText('Board settings',{exact:true}))
 fireEvent.click(screen.getByRole('button',{name:'Search'}))
 expect(location.hash).toBe('#search?q=lease&in=')
 expect(history.length).toBe(depth+2)
 console.log('Verified: typing replaces the search entry and explicit return to search pushes its retained query.')
})

/// A search is the one view here whose subject is a question rather than a row, so a link to it that
/// dropped the question would open an empty box -- a link that "works" and shows nothing, which is the
/// failure every other test in this file is also about.
test('a shared search link arrives with its query already run', async () => {
  await open('#search?q=lease&in=agentboard')
  await waitFor(() => expect(screen.getByText('Task 26')).toBeDefined())
  expect((screen.getByRole('textbox',{name:/Search (all projects|this project|shared board content)/}) as HTMLInputElement).value,
    'the box shows what the link asked for').toBe('lease')
  expect(asked.some(p => p.startsWith('/search?q=lease')), 'and the board was asked it').toBe(true)
  // The search is scoped exactly like the four surfaces it searches; a board-wide read here would
  // quietly show rows the list beside it hides.
  expect(scoped.some(p => p.startsWith('/search')), 'through the project-scoped client').toBe(true)
  expect(screen.getByText('Showing 1 of 3 matching tasks'),
    'and the count is what matched, not what came back').toBeDefined()
  console.log('Verified: #search?q= runs its query on arrival, in scope, and reports the total that matched.')
})

/// A hit IS a reference, so opening one must be the same navigation a `#26` in a message already is --
/// one history entry, undoable. Anything else and Back out of a result list would leave the reader in a
/// search box with nothing in it, having lost the query they came with.
test('a search result is followed like any other reference, and Back returns to the results', async () => {
  await open('#search?q=lease&in=')
  const result = await screen.findByText('Task 26')
  const depth = history.length

  fireEvent.click(result)
  expect(history.length, 'a hit earns an entry the same way a chip does').toBe(depth + 1)
  expect(location.hash, 'and lands on the task it named').toBe('#task/26?in=')

  await act(async () => { history.back(); await new Promise(resolve => setTimeout(resolve, 50)) })
  await waitFor(() => expect(location.hash).toBe('#search?q=lease&in='))
  expect((screen.getByRole('textbox',{name:/Search (all projects|this project|shared board content)/}) as HTMLInputElement).value,
    'with the query still in the box, because the URL carried it').toBe('lease')

  // Left where it was found. jsdom keeps the forward entry after a back(), and the next pushState
  // discards it -- so a test that ends rewound silently costs the NEXT test's push its increment, and
  // the failure surfaces in whichever history assertion happens to run later. `beforeEach` cannot undo
  // this: replaceState replaces an entry, it does not reset the stack.
  await act(async () => { history.forward(); await new Promise(resolve => setTimeout(resolve, 50)) })
  console.log('Verified: following a hit pushes one entry, and Back restores the search that found it.')
})

/// Two searches that behave differently and never mention each other is the failure worth avoiding here.
/// The channel box reaches one room's whole message history and renders rows in their conversation; the
/// board search reaches three kinds and cannot. Both earn their place, so the narrow one hands its query
/// to the wide one rather than leaving the reader to type it again and wonder why the answers differ.
test('the channel search hands its query to the board-wide one rather than competing with it', async () => {
  await open('#channel/engineering?in=')
  const box = await screen.findByLabelText('Search this channel')
  await act(async () => { fireEvent.change(box, { target: { value: 'lease' } }) })
  await act(async () => { fireEvent.click(await screen.findByRole('button',{name:'Search all projects'})) })
  await waitFor(() => expect(location.hash).toBe('#search?q=lease&in='))
  expect((screen.getByRole('textbox',{name:/Search (all projects|this project|shared board content)/}) as HTMLInputElement).value,
    'the reader types the query once').toBe('lease')
  console.log('Verified: the channel search carries its query across to the board-wide search.')
})

/// The merge that brought the agent overview in added a SECOND place that navigates, and it compiled
/// against the flag the history fix had just deleted -- a clean text merge with a semantic hole in it.
/// Both entry points now go through one `follow`, and this is what holds them there: a navigation the
/// reader did not name by hand is undoable, wherever in the app it was offered from.
test('opening a task from the agent overview is undoable, like any followed reference', async () => {
  await open('#agents?in=')
  const held = await screen.findByText(/#27/)
  const depth = history.length

  fireEvent.click(held)
  expect(history.length, 'the overview earns an entry the same way a chip does').toBe(depth + 1)
  expect(location.hash, 'and lands on the task it named').toBe('#task/27?in=')

  await act(async () => { history.back(); await new Promise(resolve => setTimeout(resolve, 50)) })
  await waitFor(() => expect(location.hash).toBe('#agents?in='))
  console.log('Verified: a task opened from the agent overview pushes one entry and Back returns to the roster.')
})

// ── The Releases view, and the marker on it ───────────────────────────────────────────────────────
//
// These live here rather than in a file of their own for the same reason everything above does: the
// marker is a fact about a stored string, a read that lands after the app has mounted, and a view that
// may already be open when it does. version.test.ts proves the comparison and the storage rules in
// isolation; nothing there can catch a dot that is drawn before `/version` answers, cleared on load
// instead of on open, or shown to somebody who has never been here.

/** The nav marker, or null. Labelled rather than found by class: a marker a screen reader cannot
 *  perceive is a marker that quietly excludes, so the label is part of what is being guaranteed. */
const marker = () => screen.queryByLabelText('New release notes since you last looked')

/// SILENT ON A FIRST VISIT. A browser with nothing stored has not missed a release -- it has never been
/// here. Marking everything for a first-time reader is the noise that teaches people the dot means
/// nothing, after which it means nothing.
test('a first visit records the running version and shows no marker', async () => {
  await open('#tasks?in=')
  await waitFor(() => expect(localStorage.getItem('board-release-seen')).toBe('0.6.0'))
  expect(marker(), 'nothing was missed, so nothing is marked').toBeNull()
  expect(screen.getByTitle(/What this board is running/).textContent,
    'and the real version replaces the hardcoded one beside the wordmark').toBe('0.6.0')
  console.log('Verified: a first visit stores the running version quietly and marks nothing.')
})

test('a browser that last saw an older release is marked, without anything being blocked', async () => {
  localStorage.setItem('board-release-seen', '0.5.0')
  await open('#tasks?in=')
  await waitFor(() => expect(marker()).not.toBeNull())
  // NEVER MODAL. The reader is still looking at the view they asked for, with nothing over it and
  // nothing to dismiss -- the whole difference between this and the patch-note dialog everybody hates.
  expect(screen.getByText('Task 26'), 'the view the reader asked for is untouched').toBeDefined()
  expect(document.querySelector('.modal-backdrop'), 'and nothing is covering it').toBeNull()
  expect(localStorage.getItem('board-release-seen'), 'and merely loading the page reads nothing').toBe('0.5.0')
  console.log('Verified: an older stored release marks the nav item and blocks nothing on the way.')
})

/// CLEARED ON OPEN, NOT ON LOAD. Recording the version at load would mark a reader as having read notes
/// they never saw -- right once per release, then silently wrong forever after.
test('opening the Releases view clears the marker, and only then', async () => {
  localStorage.setItem('board-release-seen', '0.5.0')
  await open('#tasks?in=')
  await waitFor(() => expect(marker()).not.toBeNull())

  fireEvent.click(screen.getByText('Releases'))
  await waitFor(() => expect(marker()).toBeNull())
  expect(localStorage.getItem('board-release-seen'), 'and it stays cleared across a reload').toBe('0.6.0')
  expect(location.hash, 'the view is deep-linkable, like agents and insights').toBe('#releases?in=')
  console.log('Verified: the marker survives until the Releases view is opened, then clears for good.')
})

/// A ROLLBACK IS NOT NEWS. Redeploying an older image gives the reader nothing to read, and a dot
/// saying otherwise would be a lie about the one thing this control claims.
test('a board older than the version this browser saw is not marked as new', async () => {
  localStorage.setItem('board-release-seen', '0.7.0')
  await open('#tasks?in=')
  await waitFor(() => expect(screen.getByTitle(/What this board is running/)).toBeDefined())
  expect(marker(), 'going backwards is not a new release').toBeNull()
  expect(localStorage.getItem('board-release-seen'),
    'and the high-water mark is not lowered, so rolling forward will not re-mark').toBe('0.7.0')
  console.log('Verified: a rollback marks nothing and leaves the stored version where it was.')
})

/// Both storage APIs THROW when site data is blocked. The marker is allowed to be permanently off on
/// such a browser. The board is not allowed to be.
test('a browser with storage blocked runs the whole board, with no marker at all', async () => {
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') },
    removeItem() { throw new Error('denied') }, clear() {}, key: () => null, length: 0 }
  const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!
  Object.defineProperty(window, 'localStorage', { configurable: true, value: broken })
  try {
    // Signed in through the form, because that is what a browser that cannot keep a token has to do.
    history.replaceState(null, '', '/#tasks?in=')
    render(<App/>)
    await act(async () => {
      fireEvent.click(await screen.findByText('Local admin / agent token'))
      fireEvent.change(await screen.findByLabelText('Workspace token'), { target: { value: token } })
      fireEvent.click(screen.getByText('Open workspace'))
    })
    await waitFor(() => expect(screen.getByText('Task 26')).toBeDefined())
    await waitFor(() => expect(screen.getByTitle(/What this board is running/)).toBeDefined())
    expect(marker(), 'nothing can be compared, so nothing is claimed').toBeNull()
    fireEvent.click(screen.getByText('Releases'))
    await waitFor(() => expect(screen.getByText('AgentBoard 0.6.0')).toBeDefined())
  } finally { Object.defineProperty(window, 'localStorage', original) }
  console.log('Verified: storage that throws costs the marker and nothing else.')
})

/// The view's own job: say which notes describe the board in front of you, and do it without reading
/// every release ever shipped.
test('#releases opens the notes for the running version, newest first, and reads only that one', async () => {
  await open('#releases?in=')
  await waitFor(() => expect(screen.getByText('What changed in this one.')).toBeDefined())

  // The list, not the document beside it. `releases` itself carries the `release` tag and is an index
  // rather than a release, so a view that trusted the tag alone would file it as one.
  const listed = [...document.querySelectorAll('.release-link small')].map(node => node.textContent)
  expect(listed, 'newest first by the version in the path, and the tagged index page is not a release')
    .toEqual(['releases/0-6-0', 'releases/0-5-0'])
  expect(document.querySelectorAll('.document-body h1')[0].textContent,
    'and the one document on screen is the running version’s').toBe('AgentBoard 0.6.0')
  expect(asked.filter(p => p.startsWith('/wiki/page')).length, 'one note is read, not every note').toBe(1)
  expect(scoped.some(p => p.includes('tag=release')),
    'release notes are read board-wide: they describe the deployment, not a project').toBe(false)
  console.log('Verified: #releases opens the running version’s notes and reads no other release.')
})

/// A wiki link is intercepted on click, so its href was invisible until somebody copied the link
/// address or middle-clicked -- and then it was `#onboarding`, which the router parses to nothing. The
/// click working is exactly what hid it. Releases renders the same Markdown through the same component
/// and always wrote the real route, which is how the wiki ended up the last place with the short form.
test('a link inside a wiki page is a URL that actually works when copied', async () => {
  await open('#page/onboarding?in=')
  const link = await screen.findByRole('link', { name: /working together/i })
  expect(link.getAttribute('href'), 'the href is the route grammar, not a bare path').toBe('#page/onboarding/working-together')
  expect(parseRoute(link.getAttribute('href')!.slice(1)), 'and it parses back to a route the app can open')
    .toMatchObject({ kind: 'page', target: 'onboarding/working-together' })
  console.log('Verified: a wiki link copied out of the page is a URL the app can open.')
})

/// `blocked` and `orphaned` are computed on read, and the API has accepted both as `?state=` all along.
/// The dropdown offered the four STORED states, so a reader could see a deferred task in the list and
/// had no way to ask for only those -- the filter and the rows disagreed about what a state was.
test('the state filter can ask for the states the list actually shows', async () => {
  await open('#tasks?in=')
  const filter = await screen.findByLabelText('Filter by state')
  const offered = [...filter.querySelectorAll('option')].map(o => o.getAttribute('value'))
  expect(offered, 'every state the rows can display is selectable').toEqual(
    expect.arrayContaining(['open', 'claimed', 'blocked', 'orphaned', 'done', 'cancelled']))

  await act(async () => { fireEvent.change(filter, { target: { value: 'blocked' } }) })
  await waitFor(() => expect(asked.some(p => p.includes('state=blocked'))).toBe(true))
  console.log('Verified: blocked and orphaned are offered, and the choice reaches the API.')
})

/// THE PROMISE IS "PROJECTS ORGANISE, THEY NEVER HIDE", AND A COUNT IS THE ONLY THING THAT KEEPS IT.
/// The open-questions list spans every channel, so a project scope really can leave questions off it --
/// and an empty list under the heading "Nothing is waiting on an answer" is the most confident wrong
/// thing this board can say, because the reader has no second surface to check it against. Search has
/// reported this number since projects landed; this list threw the same field away, which is a bug only
/// the whole app can show, since the payload carried it and the type did not.
///
/// The live tail in the same run is the control: a channel the sidebar offered is inside the scope, so
/// its own count is zero and the line must not appear at all. A notice that shows up everywhere is one
/// nobody reads by the week after it ships.
test('the open-questions list reports what the project scope left out, and the live tail does not invent one', async () => {
  excludedQuestions = 2
  await open('#questions?in=')

  const note = await screen.findByText(/further matches are in other projects/)
  expect(note.textContent, 'the number is the board\'s own, beside the list it qualifies').toContain('2 further')
  expect(note.textContent, 'in the same words search uses, so the board says this one thing one way')
    .toContain('Projects organise; they never hide.')
  expect(document.querySelector('.modal-backdrop'), 'and it interrupts nothing').toBeNull()

  // Into the room, where the scope is hiding nothing and there is therefore nothing to say. `Message
  // 115` rather than 117, which the fixture gives a body of its own for the reference tests.
  fireEvent.click(screen.getByRole('button', { name: /Message board/ }))
  await waitFor(() => expect(screen.getByText('Message 115')).toBeDefined())
  expect(screen.queryByText(/in other projects/), 'a channel is inside the scope, so its tail claims no exclusions')
    .toBeNull()

  console.log('Verified: the open-questions list states how many questions the scope left out, and the channel tail states none.')
})

/// The wiki tree is the only inventory of the wiki there is: nothing else on this board will tell a
/// reader that a page exists. A scope that thinned it silently would therefore not merely hide pages,
/// it would remove the means of finding out they were hidden -- and the empty-tree state below the
/// count invites the reader to write the first page, which on a wiki that is already written is not a
/// small inaccuracy. The count goes next to the DOCUMENTS total, because that total is what a reader
/// otherwise takes for the size of the wiki.
test('the wiki tree says how many pages the project scope is keeping out of it', async () => {
  excludedWikiPages = 4
  await open('#wiki?in=')

  const note = await screen.findByText(/further matches are in other projects/)
  expect(note.textContent, 'the server\'s count, not a hedge').toContain('4 further')
  expect(document.querySelector('.wiki-tree')!.contains(note),
    'beside the document count it qualifies, not buried in the page being read').toBe(true)
  expect(screen.getByText('Onboarding'), 'and the tree it annotates is still the tree').toBeDefined()

  console.log('Verified: a scoped wiki tree states how many pages it is not listing, beside its own count.')
})

/// ATTACHING A FILE, WHICH IS THE ONE THING IN A MESSAGE THAT CANNOT BE DONE IN THE ORDER IT READS.
/// A message is append-only, so its body has to carry `!file-…` at the moment it is posted, which means
/// the upload is a separate request that has to finish FIRST. Everything below is a consequence of that
/// ordering: the reference is written into a draft, the file exists before anything points at it, and
/// the composer therefore owns a row it may still have to take back.

/** The composer, signing as a name the roster knows. The shared token owns nothing of its own, so this
 *  is the state in which an upload has somebody to belong to. */
async function composerSigningAsAgent(): Promise<HTMLTextAreaElement> {
  await open('#channel/engineering?in=')
  const box = await screen.findByLabelText('Message') as HTMLTextAreaElement
  fireEvent.change(screen.getByLabelText('Sender'), { target: { value: 'agent-two' } })
  await waitFor(() => expect(screen.getByRole('button', { name: /Attach a file/ })).toHaveProperty('disabled', false))
  return box
}

const png = (name: string) => new File(['\x89PNG'], name, { type: 'image/png' })

test('a chosen file is uploaded before anything is posted, and its reference lands where the cursor was', async () => {
  const box = await composerSigningAsAgent()
  fireEvent.change(box, { target: { value: 'Render came out wrong. Look.' } })
  box.setSelectionRange('Render came out wrong.'.length, 'Render came out wrong.'.length)

  await act(async () => {
    fireEvent.change(screen.getByLabelText('File to attach'), { target: { files: [png('digest-render.png')] } })
  })

  await waitFor(() => expect(box.value).toContain('!file-'))
  // Mid-sentence, not appended: a reader who writes "the render: " and attaches there means there.
  expect(box.value, 'the token sits at the caret, spaced so the server will see it start a word')
    .toBe('Render came out wrong. !file-111111111111 Look.')
  expect(uploads, 'and the shared token named the owner, because it has no identity to lend')
    .toEqual([{ filename: 'digest-render.png', uploadedBy: 'agent-two' }])
  expect(sent.some(request => request.startsWith('POST /messages')),
    'the file exists before the message does -- the body could not otherwise carry its id').toBe(false)
  expect(screen.getByLabelText('Withdraw digest-render.png'), 'and the draft holds it, withdrawable').toBeDefined()
  console.log('Verified: a chosen file uploads first and its reference is inserted at the caret.')
})

/// THE CASE THE FEATURE EXISTS FOR. A screenshot is never a file on disk -- it is bytes on the clipboard
/// and nothing else -- so a control that only opened a file picker would miss the one thing people most
/// want to attach, while looking complete.
test('a screenshot pasted into the composer is uploaded and named in the draft', async () => {
  const box = await composerSigningAsAgent()
  // No name, which is how a clipboard image arrives in some browsers and the reason the name is made up
  // rather than stored empty: the filename is what the reference renders as its label.
  const pasted = new File(['\x89PNG'], '', { type: 'image/png' })
  await act(async () => {
    fireEvent.paste(box, { clipboardData: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => pasted }], files: [pasted] } })
  })

  await waitFor(() => expect(uploads).toHaveLength(1))
  expect(uploads[0].filename, 'an unnamed clipboard file is given one').toBe('pasted-image.png')
  expect(box.value, 'and the body names it, so the message that is posted will carry the reference')
    .toBe('!file-111111111111 ')
  console.log('Verified: a clipboard image uploads on paste and its reference is written into the draft.')
})

/// SAY WHY, RATHER THAN OFFER A BUTTON THAT 400s. A message is signed with free text and an attachment
/// is not: it has an owner, that owner is a real agent row, and the workspace token has none of its own
/// to lend. The name in the AS box is the only sensible thing to send, so when that name is not an agent
/// the honest answer is the reason and the remedy -- not an upload that fails after the reader has
/// already chosen the file.
test('the shared token signing as a name that is no agent is told why, not handed a button', async () => {
  await open('#channel/engineering?in=')
  await screen.findByLabelText('Message')

  // 'human' is the stored default, and the roster knows only agent-two.
  await waitFor(() => expect(document.querySelector('.attach-note')).not.toBeNull())
  const note = document.querySelector('.attach-note')!
  expect(note.textContent, 'the name it would have filed the file under is named').toContain('human')
  expect(note.textContent, 'and what to do about it is said here, not discovered by trying')
    .toMatch(/Put an agent.s name beside AS, or open this board with that agent.s own token/)
  expect(screen.getByRole('button', { name: /Attach a file/ }), 'the control is not offered meanwhile')
    .toHaveProperty('disabled', true)
  expect(uploads, 'so nothing was ever sent for the board to refuse').toHaveLength(0)

  fireEvent.change(screen.getByLabelText('Sender'), { target: { value: 'agent-two' } })
  await waitFor(() => expect(screen.getByRole('button', { name: /Attach a file/ })).toHaveProperty('disabled', false))
  expect(document.querySelector('.attach-note'), 'and naming a real agent lifts it').toBeNull()
  console.log('Verified: an unusable attach control explains itself and becomes usable when the name is an agent.')
})

/// THREE REFUSALS THAT MEAN THREE DIFFERENT THINGS. Too big for one file, out of room for this agent,
/// and the object store being down are different problems with different remedies, and the server has
/// already written each sentence for a person. Averaging them into "upload failed" would throw away the
/// only part worth reading.
test('too big, out of room and the store being down reach the reader as three different sentences', async () => {
  const box = await composerSigningAsAgent()
  const refusals = [
    { status: 413, title: 'That file is 12 MB. The limit is 10 MB per file.' },
    { status: 409, title: 'This agent is at its attachment quota. Delete something it no longer references, or ask an operator to raise the limit.' },
    { status: 503, title: 'The attachment store is not reachable, so this file was not saved. Nothing you sent is wrong.' },
  ]
  expect(new Set(refusals.map(r => r.title)).size, 'the three the server distinguishes').toBe(3)

  for (const refusal of refusals) {
    uploadRefusal = refusal
    await act(async () => {
      fireEvent.change(screen.getByLabelText('File to attach'), { target: { files: [png('digest-render.png')] } })
    })
    // Verbatim. The server wrote it for a human, and a client paraphrase would be a second, staler copy
    // of a rule that lives on the server -- including the limit, which this browser does not know.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(refusal.title))
  }

  expect(box.value, 'and a refused file leaves no reference behind in the draft').toBe('')
  expect(document.querySelector('.draft-file'), 'nor a chip for a row that was never created').toBeNull()
  console.log('Verified: 413, 409 and 503 each reach the composer as the sentence the server wrote.')
})

/// AN UPLOAD INTO A DRAFT THAT IS NEVER SENT IS A REAL ROW AGAINST A REAL QUOTA. Removing one from the
/// draft therefore has to withdraw it, and the workspace token may withdraw any attachment precisely
/// because it is not the owner of what it just uploaded.
test('withdrawing a file from a draft takes it off the board and its reference out of the body', async () => {
  const box = await composerSigningAsAgent()
  fireEvent.change(box, { target: { value: 'Before' } })
  box.setSelectionRange(6, 6)
  await act(async () => {
    fireEvent.change(screen.getByLabelText('File to attach'), { target: { files: [png('digest-render.png')] } })
  })
  await waitFor(() => expect(box.value).toBe('Before !file-111111111111 '))

  await act(async () => { fireEvent.click(screen.getByLabelText('Withdraw digest-render.png')) })

  await waitFor(() => expect(screen.queryByLabelText('Withdraw digest-render.png')).toBeNull())
  expect(sent, 'the row is withdrawn rather than merely forgotten, or it would sit in the quota')
    .toContain('DELETE /attachments/file-111111111111')
  expect(box.value, 'and the reference goes with it, along with the one space it brought').toBe('Before ')
  console.log('Verified: removing a draft attachment withdraws the row and removes its reference.')
})


test('individual focused messages expose a Markdown download', async () => {
  const spy = vi.spyOn(markdownDownloads, 'downloadMarkdown').mockImplementation(() => {})
  try {
    await open('#message/6?in=')
    fireEvent.click(await screen.findByRole('button', { name: 'Download message ^6 as Markdown' }))
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0][0].text).toContain('Message ^6')
    expect(spy.mock.calls[0][0].filename).toContain('message-6-')
    console.log('Verified: focused message download targets that individual message.')
  } finally { spy.mockRestore() }
})


test('single-project metadata sets the initial scope and removes the project switcher', async () => {
  dedicatedProject = 'demo-project'
  await open('')
  await screen.findByText('Single-project board')
  expect(document.querySelector('.project-picker')).toBeNull()
  expect(screen.getByRole('button', {name:'Open project wiki'})).toBeTruthy()
  expect(scoped.some(p => p.includes('/channels'))).toBe(true)
  await waitFor(() => expect(location.hash).toBe('#insights?in=demo-project'))
  console.log('Verified: dedicated mode selects the canonical project before workspace rendering and removes switching.')
})

test('an explicit foreign-project bookmark is refused rather than silently reassigned', async () => {
  dedicatedProject = 'demo-project'
  history.replaceState(null, '', '/#tasks?in=agentboard')
  sessionStorage.setItem('board-token', token)
  render(<App/>)
  expect((await screen.findByRole('alert')).textContent).toContain('another project')
  expect(screen.queryByRole('group',{name:'Project work'})).toBeNull()
  console.log('Verified: conflicting explicit project bookmarks show a refusal before loading content.')
})


test('dedicated mode preserves a task deep link instead of replacing it with the overview', async () => {
  dedicatedProject = 'demo-project'
  await open('#task/26?in=demo-project')
  await screen.findByText('Task 26')
  expect(document.getElementById('task-26')!.className).toContain('focused')
  expect(location.hash).toBe('#task/26?in=demo-project')
  console.log('Verified: existing dedicated-project task links retain their target and focused row.')
})


test('email sign-in keeps a task deep link and stores only the returned session',async()=>{
  history.replaceState(null,'','/#task/26?in=')
  render(<App/>);
  fireEvent.change(await screen.findByLabelText('Email'),{target:{value:'person@example.test'}})
  fireEvent.change(screen.getByLabelText('Password'),{target:{value:'test-password-only'}})
  fireEvent.click(screen.getByText('Open workspace'))
  await waitFor(()=>expect(screen.getByText('Task 26')).toBeDefined())
  expect(sessionStorage.getItem('board-token')).toBe('human-session-test')
  expect(localStorage.getItem('board-token')).toBeNull()
  console.log('Verified: email sign-in preserves deep links and stores the opaque session instead of the password.')
})
test('a verified human can upload without naming or impersonating an agent',async()=>{
  humanCaller={agentId:null,isAdmin:false,humanId:'test-person',humanName:'Pat'}
  await open('#channel/engineering?in=')
  await waitFor(()=>expect(screen.getAllByText('Pat').length).toBeGreaterThan(0))
  expect(screen.queryByLabelText('Sender')).toBeNull()
  const input=await screen.findByLabelText('File to attach') as HTMLInputElement
  fireEvent.change(input,{target:{files:[new File(['human file'],'note.txt',{type:'text/plain'})]}})
  await waitFor(()=>expect(uploads.length).toBe(1))
  expect(uploads[0].uploadedBy).toBeUndefined()
  console.log('Verified: authenticated humans have uploads enabled and send no invented agent owner.')
})

for (const dedicated of [null, 'agentboard']) {
  test(`setup guide opens shared onboarding outside the selected project (${dedicated ?? 'multi-project'})`, async () => {
    dedicatedProject = dedicated
    await open('#agents')
    fireEvent.click(await screen.findByRole('button', {name:'Agent connection guide'}))
    fireEvent.click(screen.getByRole('button', {name:'Full onboarding'}))
    await waitFor(() => expect(location.hash).toContain('board'))
    await waitFor(() => expect(document.body.textContent).toContain('Start here.'))
    expect(location.hash).toContain('onboarding')
    console.log('Verified: first-agent documentation switches to shared board scope in both board modes.')
  })
}

test('project settings is a scoped destination with flat sections',async()=>{
 await open('#tasks?in=agentboard')
 await screen.findByText('Task 26')
 expect(screen.queryByText('Project ownership')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Project settings'}))
 await screen.findByRole('heading',{name:'Project settings'})
 expect(parseRoute(location.hash)).toEqual({kind:'project-settings',target:'general'})
 expect(screen.queryByRole('dialog')).toBeNull()
 expect(screen.getByText('Project ownership')).toBeTruthy()
 fireEvent.click(screen.getByRole('link',{name:'Teams'}))
 expect(parseRoute(location.hash)).toEqual({kind:'project-settings',target:'teams'})
 expect(screen.getByRole('link',{name:'Teams'}).getAttribute('aria-current')).toBe('page')
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:/^Tasks/}))
 console.log('Verified: project settings has a shareable route and flat General/Teams/Responsibilities navigation.')
})

test('archived channel history remains reachable without a message composer', async()=>{
  archivedChannel = true
  await open('#channel/engineering?in=')
  await screen.findByText('Archived channels')
  expect(screen.queryByLabelText('Message')).toBeNull()
  expect(await screen.findByRole('button',{name:'Restore channel'})).toBeTruthy()
  expect(screen.queryByRole('button',{name:'Archive channel'})).toBeNull()
  expect(document.body.textContent).toContain('history is preserved')
  console.log('Verified: archived history remains reachable, hides the composer, and offers admin restoration.')
})

for (const dedicated of [null, 'agentboard']) {
  test(`teams and HR have their own sidebar entry below Agents and preserve deep links (${dedicated ?? 'multi-project'})`, async () => {
    dedicatedProject = dedicated
    humanCaller = {agentId:'agent-two',isAdmin:false}
    await open('#provisioning?in=agentboard')
    const teams = await screen.findByRole('button', {name:'Teams · HR'})
    const agents = screen.getByRole('button', {name:'Agents'})
    expect(teams.getAttribute('aria-current')).toBe('page')
    expect(agents.className).not.toContain('active')
    expect(screen.getByRole('button', {name:'Agents'}).nextElementSibling).toBe(screen.getByRole('button', {name:'Teams · HR'}))
    expect(screen.queryByRole('navigation', {name:'Agents sections'})).toBeNull()
    expect(await screen.findByRole('heading', {name:'Teams · HR'})).toBeTruthy()
    expect(asked).toContain('/provisioning/plans')
    expect(scoped.some(path=>path.startsWith('/provisioning/'))).toBe(false)
    await waitFor(()=>expect((screen.getByRole('button', {name:'Refresh'}) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', {name:'Agents'}))
    await screen.findByRole('heading', {name:'Agents'})
    await waitFor(()=>expect(parseRoute(location.hash)?.kind).toBe('agents'))
    fireEvent.click(screen.getByRole('button', {name:'Teams · HR'}))
    await screen.findByRole('heading', {name:'Teams · HR'})
    await waitFor(()=>expect(parseRoute(location.hash)?.kind).toBe('provisioning'))
    expect(screen.queryByRole('button', {name:'Approve'})).toBeNull()
    console.log('Verified: Teams/HR sidebar placement and deep links stay available to non-admin readers in both project modes.')
  })
}


test('issue deep links and triage open canonical work without starting a task',async()=>{
  await open('#issue/7?in=agentboard')
  await screen.findByRole('heading',{name:'Export failure'})
  expect(location.hash).toBe('#issue/7?in=agentboard')
  fireEvent.click(screen.getByRole('button',{name:'Open linked tasks'}))
  await screen.findByText('Task 26')
  expect(asked.some(p=>p.startsWith('/tasks?')&&p.includes('issueId=7'))).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'Issues · Triage'}))
  fireEvent.click(await screen.findByRole('button',{name:'Triage'}))
  await waitFor(()=>expect(asked.some(p=>p.startsWith('/issues?')&&p.includes('status=reported'))).toBe(true))
  expect(sent.some(p=>p.startsWith('POST /tasks'))).toBe(false)
  console.log('Verified: issue deep links, task membership filters and triage share the app without implying execution.')
})

test('board settings replace the agent subnavigation and retain instruction drafts across navigation',async()=>{
 await open('#settings?in=agentboard')
 await screen.findByText('Shared test rules')
 expect(scoped.some(path=>path.startsWith('/instructions/'))).toBe(false)
 expect(screen.queryByRole('navigation',{name:'Agents sections'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Edit shared rules'}))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Unsaved shared rules'}})
 fireEvent.click(screen.getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 expect(screen.queryByRole('navigation',{name:'Agents sections'})).toBeNull()
 fireEvent.click(within(screen.getByRole('button', {name:'Agents'}).closest('aside')!).getByRole('button',{name:'Board settings'}))
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('Unsaved shared rules')
 expect(parseRoute(location.hash)?.kind).toBe('settings')
 console.log('Verified: board settings use unscoped reads, remove redundant agent tabs and preserve shared drafts across navigation.')
})


test('avatar preferences stay separate from sidebar administration and dismiss on outside navigation', async () => {
  humanCaller = { agentId: null, localAdminToken: true, isAdmin: true }
  await open('#agents?in=agentboard')
  await screen.findByRole('heading', { name: 'Agents' })
  const avatar = screen.getByLabelText('Profile and settings')
  const menu = avatar.closest('details') as HTMLDetailsElement
  fireEvent.click(avatar)
  expect(menu.open).toBe(true)
  expect(within(menu).getByLabelText('Color theme')).toBeTruthy()
  expect(within(menu).getByLabelText('Automatically load external images')).toBeTruthy()
  expect(within(menu).queryByText('Admin settings')).toBeNull()
  expect(within(menu).queryByRole('button', {name:'Board settings'})).toBeNull()
  const settings=within(screen.getByRole('group',{name:'Board administration'})).getByRole('button',{name:'Board settings'})
  await act(async()=>{})
  fireEvent.pointerDown(settings)
  expect(menu.open,'outside pointer dismisses before navigation').toBe(false)
  fireEvent.click(settings)
  await screen.findByText('Shared test rules')
  expect(menu.open).toBe(false)
  expect(parseRoute(location.hash)?.kind).toBe('settings')
  console.log('Verified: personal preferences remain in the avatar menu; board administration is directly visible in the sidebar and outside navigation dismisses the menu.')
})

test('non-administrator avatar menu retains preferences without administrator actions', async () => {
  humanCaller = { agentId: 'agent-two', isAdmin: false }
  await open('#agents?in=agentboard')
  await screen.findByRole('heading', { name: 'Agents' })
  const avatar = screen.getByLabelText('Profile and settings')
  fireEvent.click(avatar)
  const menu = avatar.closest('details')!
  expect(within(menu).getByLabelText('Automatically load external images')).toBeTruthy()
  expect(within(menu).queryByRole('region', { name: 'Administration' })).toBeNull()
  expect(within(menu).queryByRole('button', { name: 'Board settings' })).toBeNull()
  expect(within(menu).queryByRole('button', { name: 'Connections' })).toBeNull()
  console.log('Verified: personal preferences do not expose administration actions to non-admin identities.')
})


test('header shortcut opens assistant chats instead of the obsolete worker status dropdown', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({items:[]})))
  try {
    await open('#agents?in=agentboard')
    await screen.findByRole('heading', {name:'Agents'})
    expect(screen.queryByLabelText('Worker agents')).toBeNull()
    fireEvent.click(within(document.querySelector('.topbar') as HTMLElement).getByRole('button',{name:'Assistant chats'}))
    await screen.findByRole('region',{name:'Assistant workspace'})
    expect(parseRoute(location.hash)?.kind).toBe('assistants')
    console.log('Verified: the header opens a shareable assistant-chat route without legacy host-status reports.')
  } finally { vi.unstubAllGlobals() }
})

test('task creation drafts survive a visit to another workspace section',async()=>{
 await open('#tasks?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'New task'}))
 fireEvent.change(screen.getByLabelText('Task title'),{target:{value:'Keep my task draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:/^Tasks/}))
 expect((screen.getByLabelText('Task title') as HTMLInputElement).value).toBe('Keep my task draft')
 console.log('Verified: section navigation preserves a task creation draft.')
})

test('milestone creation survives section navigation and returning to the list route',async()=>{
 await open('#milestones?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'New milestone'}))
 fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Retained milestone'}})
 fireEvent.click(screen.getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Milestones'}))
 expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Retained milestone')
 console.log('Verified: milestone drafts survive section navigation and the list route.')
})
test('project metadata drafts survive settings sections and workspace navigation',async()=>{
 await open('#project-settings/general?in=agentboard')
 fireEvent.change(await screen.findByLabelText('Project name'),{target:{value:'Unfinished rename'}})
 fireEvent.click(screen.getByRole('link',{name:'Responsibilities'}))
 expect(parseRoute(location.hash)).toEqual({kind:'project-settings',target:'responsibilities'})
 fireEvent.click(screen.getByRole('link',{name:'General'}))
 expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('Unfinished rename')
 fireEvent.click(screen.getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(screen.getByRole('button',{name:'Project settings'}))
 expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('Unfinished rename')
 console.log('Verified: project metadata drafts survive flat-section changes and visits to another workspace destination.')
})
test('project settings links restore section and scope on initial load',async()=>{
 await open('#project-settings/teams?in=demo-project')
 await screen.findByRole('heading',{name:'Project settings'})
 expect(screen.getByText('demo-project · Changes here apply to this project.')).toBeTruthy()
 expect(screen.getByRole('link',{name:'Teams'}).getAttribute('aria-current')).toBe('page')
 console.log('Verified: copied project-settings links restore the project and section without an extra modal action.')
})

test('board settings links directly to people and uploads while people drafts survive navigation',async()=>{
 await open('#settings?in=agentboard')
 fireEvent.click(await screen.findByRole('link',{name:'Manage people'}))
 await screen.findByRole('heading',{name:'People'})
 expect(parseRoute(location.hash)?.kind).toBe('people')
 expect(screen.queryByLabelText('Current password')).toBeNull()
 fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Unfinished person'}})
 fireEvent.click(screen.getByRole('button',{name:'Back to board settings'}))
 fireEvent.click(await screen.findByRole('link',{name:'Manage uploads'}))
 await screen.findByRole('heading',{name:'Uploads'})
 expect(parseRoute(location.hash)?.kind).toBe('uploads')
 expect(screen.getByText('File upload policy applies across all projects.')).toBeTruthy()
 fireEvent.click(within(screen.getByRole('heading',{name:'Uploads'}).closest('section')!).getByRole('button',{name:'Board settings'}))
 fireEvent.click(await screen.findByRole('link',{name:'Manage people'}))
 expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Unfinished person')
 expect(scoped.some(path=>path.startsWith('/auth/accounts')||path.startsWith('/uploads/policy'))).toBe(false)
 console.log('Verified: settings has direct scoped navigation to board-wide People/Uploads and retains an unfinished account draft.')
})
test.each(['people','uploads'])('non-administrators opening %s directly see no administration controls',async destination=>{
 humanCaller={agentId:'agent-two',isAdmin:false}
 await open('#'+destination+'?in=agentboard')
 expect((await screen.findByRole('alert')).textContent).toContain('requires a board administrator')
 expect(screen.queryByRole('button',{name:'Create account'})).toBeNull()
 expect(screen.queryByRole('button',{name:'Allow uploads'})).toBeNull()
 console.log('Verified: '+destination+' deep links preserve the administrator boundary.')
})


test('agent instructions survive workspace navigation and guard project switches until discarded',async()=>{
 await open('#agents?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Details / edit'}))
 fireEvent.click(screen.getByRole('link',{name:'Instructions'}))
 fireEvent.click(await screen.findByRole('button',{name:'Edit agent additions'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Markdown'}),{target:{value:'Retain across the workspace'}})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:/^Tasks/}))
 await screen.findByRole('button',{name:'New task'})
 expect(screen.queryByRole('textbox',{name:'Markdown'})).toBeNull()
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Agents'}))
 fireEvent.click(screen.getByRole('button',{name:'Details / edit'}))
 expect((screen.getByRole('textbox',{name:'Markdown'}) as HTMLTextAreaElement).value).toBe('Retain across the workspace')
 const confirm = vi.spyOn(window,'confirm').mockReturnValue(false)
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 expect(confirm).toHaveBeenCalledWith('Discard unsaved changes and switch projects?')
 expect((screen.getByRole('textbox',{name:'Markdown'}) as HTMLTextAreaElement).value).toBe('Retain across the workspace')
 fireEvent.click(screen.getByRole('button',{name:'Discard edits'}))
 confirm.mockClear()
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 await waitFor(()=>expect(document.querySelector('.project-current')?.textContent).toContain('demo-project'))
 expect(confirm).not.toHaveBeenCalled()
 confirm.mockRestore()
 console.log('Verified: agent instruction drafts survive workspace navigation and participate in the project-switch discard guard, which clears after explicit discard.')
})


test('copied agent section links open the editor and history restores sections without losing drafts',async()=>{
 await open('#agent/agent-two?section=instructions&in=demo-project')
 fireEvent.click(await screen.findByRole('button',{name:'Edit agent additions'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Markdown'}),{target:{value:'History keeps this'}})
 const nav=within(screen.getByRole('navigation',{name:'Settings sections for agent-two'}))
 expect(nav.getByRole('link',{name:'Instructions'}).getAttribute('aria-current')).toBe('page')
 expect(nav.getByRole('link',{name:'Access'}).getAttribute('href')).toBe('#agent/agent-two?section=access&in=demo-project')
 fireEvent.click(nav.getByRole('link',{name:'Overview'}))
 expect(parseRoute(location.hash)).toEqual({kind:'agent',target:'agent-two',section:'overview'})
 expect(screen.queryByRole('textbox',{name:'Markdown'})).toBeNull()
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,50))})
 await waitFor(()=>expect(parseRoute(location.hash)).toEqual({kind:'agent',target:'agent-two',section:'instructions'}))
 expect((screen.getByRole('textbox',{name:'Markdown'}) as HTMLTextAreaElement).value).toBe('History keeps this')
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,50))})
 await waitFor(()=>expect(nav.getByRole('link',{name:'Overview'}).getAttribute('aria-current')).toBe('page'))
 fireEvent.click(screen.getByRole('button',{name:'Close details'}))
 expect(parseRoute(location.hash)).toEqual({kind:'agent',target:'agent-two'})
 expect(screen.queryByRole('navigation',{name:'Settings sections for agent-two'})).toBeNull()
 expect(sent.filter(path=>path.startsWith('PUT /instructions'))).toEqual([])
 console.log('Verified: copied section links open directly; Back/Forward restores flat sections and unsaved content, with close returning to the identity link.')
})


test('HR section links and workspace navigation preserve an unfinished team proposal',async()=>{
 await open('#hr/plans?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Propose a team'}))
 const title=await screen.findByRole('textbox',{name:'Team plan title'})
 fireEvent.change(title,{target:{value:'Keep the plan'}})
 fireEvent.click(screen.getByRole('link',{name:'Recruitment'}))
 expect(parseRoute(location.hash)).toEqual({kind:'hr',target:'recruitment'})
 fireEvent.click(screen.getByRole('link',{name:'Runtime approvals'}))
 expect(parseRoute(location.hash)).toEqual({kind:'runtime'})
 expect(screen.getByRole('heading',{name:'Runtime administration'})).toBeDefined()
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Teams · HR'}))
 fireEvent.click(screen.getByRole('link',{name:'Plans'}))
 expect((screen.getByRole('textbox',{name:'Team plan title'}) as HTMLInputElement).value).toBe('Keep the plan')
 expect(sent.filter(path=>path.startsWith('POST /provisioning'))).toEqual([])
 console.log('Verified: addressable HR/runtime sections and workspace navigation preserve an unfinished proposal without submission.')
})


test('runtime proposal drafts survive visits to the directory and another workspace destination',async()=>{
 await open('#runtime?in=agentboard')
 await screen.findByRole('heading',{name:'Runtime administration'})
 fireEvent.click(screen.getByText('Submit a reviewed upgrade'))
 fireEvent.change(screen.getByRole('textbox',{name:'Reviewed proposal JSON'}),{target:{value:'{"reason":"unfinished review"}'}})
 fireEvent.click(screen.getByRole('link',{name:'Teams'}))
 expect(screen.queryByRole('textbox',{name:'Reviewed proposal JSON'})).toBeNull()
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Teams · HR'}))
 fireEvent.click(screen.getByRole('link',{name:'Runtime approvals'}))
 expect((screen.getByRole('textbox',{name:'Reviewed proposal JSON'}) as HTMLTextAreaElement).value).toBe('{"reason":"unfinished review"}')
 expect(sent.filter(path=>path.startsWith('POST /provisioning/runtime-approvals'))).toEqual([])
 console.log('Verified: an unsubmitted runtime review survives section and workspace navigation without being sent.')
})


test('copied team links open archived membership in the directory and preserve project context',async()=>{
 linkedTeam={id:'legacy',name:'Legacy team',description:'Historical group',memberCount:1,archivedAt:'2026-01-01'}
 await open('#team/legacy?in=demo-project')
 expect(await screen.findByRole('heading',{name:/Legacy team/})).toBeDefined()
 expect((await screen.findByRole('link',{name:'@agent-two'})).getAttribute('href')).toBe('#agent/agent-two?in=demo-project')
 expect(location.hash).toBe('#team/legacy?in=demo-project')
 expect(screen.queryByRole('button',{name:'Add to team'})).toBeNull()
 expect(scoped.some(path=>path.startsWith('/teams'))).toBe(false)
 fireEvent.click(screen.getByRole('button',{name:'Hide members'}))
 expect(parseRoute(location.hash)).toEqual({kind:'provisioning'})
 expect(screen.queryByRole('link',{name:'@agent-two'})).toBeNull()
 console.log('Verified: copied team links open board-wide membership with scope preserved, archived editing disabled, and close returning to Teams/HR.')
})


test('project selection pushes a scoped destination and Back Forward restore both projects',async()=>{
 await open('#tasks?in=agentboard')
 await screen.findByRole('button',{name:'New task'})
 const depth=history.length
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 await waitFor(()=>expect(location.hash).toBe('#tasks?in=demo-project'))
 expect(history.length).toBe(depth+1)
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,80))})
 await waitFor(()=>expect(location.hash).toBe('#tasks?in=agentboard'))
 expect(document.querySelector('.project-current')?.textContent).toContain('AgentBoard')
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,80))})
 await waitFor(()=>expect(location.hash).toBe('#tasks?in=demo-project'))
 expect(document.querySelector('.project-current')?.textContent).toContain('demo-project')
 console.log('Verified: project selection creates one scoped entry and Back/Forward restores both destination and project.')
})

test('cancelling cross-project history restores the source entry and retains its draft before accepting a retry',async()=>{
 await open('#agent/agent-two?section=instructions&in=agentboard')
 await screen.findByRole('button',{name:'Edit agent additions'})
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 fireEvent.click(await screen.findByRole('button',{name:'Edit agent additions'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Markdown'}),{target:{value:'Do not lose this draft'}})
 const source=location.hash,depth=history.length
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,150))})
 await waitFor(()=>expect(location.hash).toBe(source))
 expect(confirm).toHaveBeenCalledTimes(1)
 expect(document.querySelector('.project-current')?.textContent).toContain('demo-project')
 expect((screen.getByRole('textbox',{name:'Markdown'}) as HTMLTextAreaElement).value).toBe('Do not lose this draft')
 expect(history.length).toBe(depth)
 confirm.mockReturnValue(true)
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,100))})
 await waitFor(()=>expect(parseProject(location.hash)).toBe('agentboard'))
 expect(document.querySelector('.project-current')?.textContent).toContain('AgentBoard')
 expect(screen.queryByRole('textbox',{name:'Markdown'})).toBeNull()
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,100))})
 await waitFor(()=>expect(parseProject(location.hash)).toBe('demo-project'))
 confirm.mockRestore()
 console.log('Verified: cancelled project traversal restores the original history entry and draft; accepting a retry changes scope without corrupting Forward.')
})


test('flat sidebar groups distinguish project work from board-wide people and administration',async()=>{
 await open('#tasks?in=agentboard')
 await screen.findByRole('button',{name:'New task'})
 const work=screen.getByRole('group',{name:'Project work'})
 const people=screen.getByRole('group',{name:'People and automation'})
 const administration=screen.getByRole('group',{name:'Board administration'})
 expect(within(work).getByRole('button',{name:'Project settings'})).toBeDefined()
 expect(within(work).getByRole('button',{name:'Project wiki'})).toBeDefined()
 expect(within(people).getByRole('button',{name:'Agents'})).toBeDefined()
 expect(within(people).getByRole('button',{name:'Teams · HR'})).toBeDefined()
 expect(within(administration).getByRole('button',{name:'Connections'})).toBeDefined()
 expect(document.querySelector('.workspace-scope')?.textContent).toBe('Project: AgentBoard')
 fireEvent.click(within(people).getByRole('button',{name:'Agents'}))
 expect(document.querySelector('.workspace-scope')?.textContent).toBe('Board-wide directory · Activity: AgentBoard')
 fireEvent.click(within(administration).getByRole('button',{name:'Board settings'}))
 expect(document.querySelector('.workspace-scope')?.textContent).toBe('Board-wide')
 expect(document.querySelector('.profile-menu')?.textContent).not.toContain('Connections')
 console.log('Verified: flat sidebar groups expose primary destinations and page scope distinguishes project content, shared directories and board settings.')
})

test('non-admin sidebar omits administrative connection entry without hiding shared settings',async()=>{
 humanCaller={agentId:'reader',isAdmin:false}
 await open('#settings?in=')
 const group=screen.getByRole('group',{name:'Board administration'})
 expect(within(group).getByRole('button',{name:'Board settings'})).toBeDefined()
 expect(within(group).queryByRole('button',{name:'Connections'})).toBeNull()
 expect(document.querySelector('.workspace-scope')?.textContent).toBe('Board-wide')
 fireEvent.click(within(screen.getByRole('group',{name:'Project work'})).getByText('Tasks',{exact:true}))
 expect(document.querySelector('.workspace-scope')?.textContent).toBe('All projects')
 console.log('Verified: shared settings remain visible to members while Connections stays an administrator entry; all-project content is labelled explicitly.')
})


function mobileViewport(initial=true){
 let matches=initial
 const listeners=new Set<()=>void>()
 vi.stubGlobal('matchMedia',(query:string)=>({get matches(){return query==='(max-width: 760px)'&&matches},addEventListener:(_:string,listener:()=>void)=>{if(query==='(max-width: 760px)')listeners.add(listener)},removeEventListener:(_:string,listener:()=>void)=>listeners.delete(listener)}))
 return (next:boolean)=>act(()=>{matches=next;listeners.forEach(listener=>listener())})
}

test('mobile navigation is a named dismissible drawer and destination selection closes it',async()=>{
 mobileViewport()
 history.replaceState(null,'','/#tasks?in=agentboard');sessionStorage.setItem('board-token',token);render(<App/>)
 const trigger=await screen.findByRole('button',{name:'Navigation'})
 expect(screen.queryByRole('group',{name:'Project work'})).toBeNull()
 expect(document.querySelector('.workspace-scope')?.textContent).toBe('Project: AgentBoard')
 trigger.focus();fireEvent.click(trigger)
 let drawer=screen.getByRole('dialog',{name:'Workspace navigation'})
 expect(trigger.getAttribute('aria-expanded')).toBe('true')
 fireEvent(drawer,new Event('cancel',{cancelable:true}))
 expect(screen.queryByRole('dialog',{name:'Workspace navigation'})).toBeNull()
 expect(document.activeElement).toBe(trigger)
 fireEvent.click(trigger);drawer=screen.getByRole('dialog',{name:'Workspace navigation'})
 fireEvent.click(within(drawer).getByRole('button',{name:'Board settings'}))
 expect(screen.queryByRole('dialog',{name:'Workspace navigation'})).toBeNull()
 expect(parseRoute(location.hash)?.kind).toBe('settings')
 expect(trigger.getAttribute('aria-expanded')).toBe('false')
 console.log('Verified: mobile navigation starts closed, has a named dialog, restores opener on cancellation and closes on destination selection.')
})

test('responsive navigation changes preserve project creation drafts and release an open drawer',async()=>{
 const resize=mobileViewport()
 history.replaceState(null,'','/#tasks?in=agentboard');sessionStorage.setItem('board-token',token);render(<App/>)
 await screen.findByRole('button',{name:'Navigation'})
 fireEvent.click(document.querySelector('.project-trigger')!);fireEvent.click(screen.getByRole('button',{name:'New project'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Project name'}),{target:{value:'Still creating'}})
 resize(false)
 expect((screen.getByRole('textbox',{name:'Project name'}) as HTMLInputElement).value).toBe('Still creating')
 expect(screen.getByRole('group',{name:'Project work'})).toBeDefined()
 resize(true)
 expect((screen.getByRole('textbox',{name:'Project name'}) as HTMLInputElement).value).toBe('Still creating')
 fireEvent.click(screen.getByRole('button',{name:'Navigation'}))
 expect(screen.getByRole('dialog',{name:'Workspace navigation'})).toBeDefined()
 resize(false)
 expect(screen.queryByRole('dialog',{name:'Workspace navigation'})).toBeNull()
 expect(screen.queryByRole('button',{name:'Navigation'})).toBeNull()
 expect(screen.getByRole('group',{name:'Project work'})).toBeDefined()
 expect((screen.getByRole('textbox',{name:'Project name'}) as HTMLInputElement).value).toBe('Still creating')
 expect(sent.some(path=>path.startsWith('POST /projects'))).toBe(false)
 console.log('Verified: resizing preserves the project picker draft and closes the mobile top-layer drawer when desktop navigation returns, without writes.')
})


test('inline task notes survive workspace navigation and guard project switches',async()=>{
 humanCaller={agentId:'agent-two',isAdmin:false}
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 await open('#tasks?in=agentboard')
 fireEvent.change(await screen.findByLabelText('Note for task 27'),{target:{value:'Unfinished completion evidence'}})
 fireEvent.click(screen.getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:/^Tasks/}))
 expect((await screen.findByLabelText('Note for task 27') as HTMLInputElement).value).toBe('Unfinished completion evidence')
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 expect(confirm).toHaveBeenCalled()
 expect((screen.getByLabelText('Note for task 27') as HTMLInputElement).value).toBe('Unfinished completion evidence')
 confirm.mockRestore()
 console.log('Verified: inline task notes survive section navigation and rejected project switches.')
})


test('replying to a linked message opens its channel and retains the exact reply target without sending',async()=>{
 await open('#message/6?in=agentboard')
 await screen.findByText('The one that was shared.')
 expect(screen.queryByLabelText('Message')).toBeNull()
 const before=sent.filter(x=>x.startsWith('POST /messages')).length
 fireEvent.click(screen.getByRole('button',{name:'Reply in ~engineering'}))
 const composer=await screen.findByLabelText('Message')
 expect(location.hash).toBe('#channel/engineering?in=agentboard')
 expect(screen.getByText('Replying to agent-two · ^6')).toBeDefined()
 expect(document.activeElement).toBe(composer)
 expect(sent.filter(x=>x.startsWith('POST /messages')).length).toBe(before)
 history.back()
 await screen.findByText('The one that was shared.')
 expect(location.hash).toBe('#message/6?in=agentboard')
 console.log('Verified: linked-message reply explicitly enters its channel with the original target, focuses the composer, sends nothing and preserves Back navigation.')
})

test('replying from channel search preserves existing composer text and clears only search mode',async()=>{
 await open('#channel/engineering?in=agentboard')
 fireEvent.change(await screen.findByLabelText('Message'),{target:{value:'My unfinished response'}})
 fireEvent.change(screen.getByLabelText('Search this channel'),{target:{value:'shared'}})
 const buttons=await screen.findAllByRole('button',{name:'Reply in ~engineering'})
 fireEvent.click(buttons[0])
 expect((await screen.findByLabelText('Message') as HTMLTextAreaElement).value).toBe('My unfinished response')
 expect((screen.getByLabelText('Search this channel') as HTMLInputElement).value).toBe('')
 expect(screen.getByText('Replying to coordinator · ^119')).toBeDefined()
 console.log('Verified: search-result reply carries its target into the channel and preserves an existing composer draft.')
})


test('linked messages in archived channels offer history without promising a writable reply',async()=>{
 archivedChannel=true
 await open('#message/6?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Open ~engineering'}))
 await screen.findByText('Archived channel · history is preserved. Restore it to add messages or tasks.')
 expect(screen.queryByLabelText('Message')).toBeNull()
 expect(screen.queryByRole('button',{name:'Reply in ~engineering'})).toBeNull()
 console.log('Verified: archived-message handoff opens preserved history without offering a writable reply.')
})


test('task filters and layout survive workspace navigation without becoming unsaved edits',async()=>{
 await open('#tasks?in=agentboard')
 await screen.findByText('Task 26')
 fireEvent.change(screen.getByLabelText('Filter by state'),{target:{value:'claimed'}})
 fireEvent.click(screen.getByText('More filters & sorting'))
 fireEvent.change(screen.getByLabelText('Filter by priority'),{target:{value:'high'}})
 fireEvent.click(within(screen.getByRole('group',{name:'Task view'})).getByRole('button',{name:'Board'}))
 fireEvent.click(screen.getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:/^Tasks/}))
 expect((screen.getByLabelText('Filter by state') as HTMLSelectElement).value).toBe('claimed')
 expect((screen.getByLabelText('Filter by priority') as HTMLSelectElement).value).toBe('high')
 expect(within(screen.getByRole('group',{name:'Task view'})).getByRole('button',{name:'Board'}).getAttribute('aria-pressed')).toBe('true')
 const confirm=vi.spyOn(window,'confirm')
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 expect(confirm).not.toHaveBeenCalled()
 await waitFor(()=>expect((screen.getByLabelText('Filter by state') as HTMLSelectElement).value).toBe(''))
 confirm.mockRestore()
 console.log('Verified: navigation retains task filters/layout, while a project switch resets the queue without a false unsaved-work prompt.')
})


test('private-message entry reviews board draft loss and returns to the exact board destination',async()=>{
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 await open('#channel/engineering?in=agentboard')
 fireEvent.change(await screen.findByLabelText('Message'),{target:{value:'Do not lose this draft'}})
 location.hash='#private'
 await waitFor(()=>expect(confirm).toHaveBeenCalled())
 expect(location.hash).toBe('#channel/engineering?in=agentboard')
 expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Do not lose this draft')
 confirm.mockReturnValue(true)
 location.hash='#private'
 await screen.findByRole('heading',{name:'Private messages'})
 expect(screen.getByRole('link',{name:'Back to board'}).getAttribute('href')).toBe('#channel/engineering?in=agentboard')
 fireEvent.click(screen.getByRole('link',{name:'Back to board'}))
 await screen.findByLabelText('Message')
 expect(location.hash).toBe('#channel/engineering?in=agentboard')
 confirm.mockRestore()
 console.log('Verified: PM entry protects unsaved board work until explicit discard, and its return link restores the original channel and project.')
})

test('project search handoffs retain the query in both directions and name the actual scope',async()=>{
 await open('#channel/engineering?in=agentboard')
 fireEvent.change(await screen.findByLabelText('Search this channel'),{target:{value:'release notes'}})
 fireEvent.click(await screen.findByRole('button',{name:'Search this project'}))
 await screen.findByRole('heading',{name:'Search this project'})
 expect(screen.getByText(/Scope: Project: AgentBoard/)).toBeTruthy()
 expect((screen.getByRole('textbox',{name:'Search this project'}) as HTMLInputElement).value).toBe('release notes')
 expect(location.hash).toContain('in=agentboard')
 fireEvent.change(screen.getByRole('textbox',{name:'Search this project'}),{target:{value:'updated query'}})
 fireEvent.click(screen.getByRole('button',{name:'Search this channel: ~engineering'}))
 expect((await screen.findByLabelText('Search this channel') as HTMLInputElement).value).toBe('updated query')
 expect(location.hash).toContain('channel/engineering')
 expect(location.hash).toContain('in=agentboard')
 console.log('Verified: channel and project search handoffs keep the current query and project while naming each destination accurately.')
})

test('shared-board search names its scope rather than promising every project',async()=>{
 await open('#search?in=board')
 expect(await screen.findByRole('heading',{name:'Search shared board content'})).toBeTruthy()
 expect(screen.getByText(/Scope: Shared board content/)).toBeTruthy()
 expect(screen.queryByRole('heading',{name:'Search all projects'})).toBeNull()
 console.log('Verified: shared-board content and all-project search have distinct visible scope labels.')
})

test('runtime section URLs and browser history preserve both independent proposal drafts',async()=>{
 await open('#runtime/allowances?in=agentboard')
 await screen.findByRole('heading',{name:'Execution allowances'})
 expect(screen.queryByRole('heading',{name:'Runtime approvals'})).toBeNull()
 fireEvent.click(screen.getByText('Submit reviewed allowance evidence'))
 fireEvent.change(screen.getByRole('textbox',{name:'Reviewed allowance JSON'}),{target:{value:'{"planId":"retained-plan"}'}})
 fireEvent.click(screen.getByRole('link',{name:'Runtime approvals'}))
 fireEvent.click(screen.getByText('Submit a reviewed upgrade'))
 fireEvent.change(screen.getByRole('textbox',{name:'Reviewed proposal JSON'}),{target:{value:'{"reason":"retained-runtime"}'}})
 fireEvent.click(screen.getByRole('link',{name:'Runtime reports'}))
 expect(parseRoute(location.hash)).toEqual({kind:'runtime',target:'reports'})
 expect(screen.queryByRole('heading',{name:'Execution allowances'})).toBeNull()
 expect(screen.queryByRole('heading',{name:'Runtime approvals'})).toBeNull()
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,80))})
 expect((await screen.findByRole('textbox',{name:'Reviewed proposal JSON'}) as HTMLTextAreaElement).value).toBe('{"reason":"retained-runtime"}')
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,80))})
 expect((await screen.findByRole('textbox',{name:'Reviewed allowance JSON'}) as HTMLTextAreaElement).value).toBe('{"planId":"retained-plan"}')
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,80))})
 expect(await screen.findByRole('heading',{name:'Runtime approvals'})).toBeTruthy()
 expect(sent.filter(path=>path.startsWith('POST /provisioning/'))).toEqual([])
 console.log('Verified: direct runtime section links, Back and Forward retain both independent proposals without sending either one.')
})

test('wiki tree page choices add a Back entry rather than replacing the previous workspace destination',async()=>{
 await open('#tasks?in=agentboard')
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Project wiki'}))
 await screen.findByRole('button',{name:/Onboarding/})
 fireEvent.click(screen.getByRole('button',{name:/Onboarding/}))
 await screen.findByRole('heading',{name:'Onboarding'})
 expect(parseRoute(location.hash)).toEqual({kind:'page',target:'onboarding'})
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,80))})
 expect(parseRoute(location.hash)).toEqual({kind:'wiki'})
 expect(screen.queryByRole('heading',{name:'Onboarding'})).toBeNull()
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,80))})
 expect(parseRoute(location.hash)).toEqual({kind:'tasks'})
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,80))})
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,80))})
 expect(await screen.findByRole('heading',{name:'Onboarding'})).toBeTruthy()
 console.log('Verified: wiki tree selection preserves its source workspace entry and Back/Forward restores the page destination.')
})


test('linked task navigation preserves the issue source and restores its filter on Forward',async()=>{
 await open('#issue/7?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Open linked tasks'}))
 await waitFor(()=>expect(parseRoute(location.hash)).toEqual({kind:'tasks',linked:{kind:'issue',id:7}}))
 await waitFor(()=>expect(asked.some(p=>p.startsWith('/tasks?')&&p.includes('issueId=7'))).toBe(true))
 await act(async()=>{history.back();await new Promise(resolve=>setTimeout(resolve,80))})
 expect(parseRoute(location.hash)).toEqual({kind:'issue',target:'7'})
 await screen.findByRole('button',{name:'Open linked tasks'})
 await act(async()=>{history.forward();await new Promise(resolve=>setTimeout(resolve,80))})
 expect(parseRoute(location.hash)).toEqual({kind:'tasks',linked:{kind:'issue',id:7}})
 expect(screen.getByText(/Tasks linked to issue 7/)).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Clear issue filter'}))
 await waitFor(()=>expect(parseRoute(location.hash)).toEqual({kind:'tasks'}))
 console.log('Verified: issue-to-tasks navigation keeps a Back entry, Forward restores the linked filter, and clearing removes its URL context.')
})

for(const [kind,source,param] of [['tasks','milestone','milestoneId'],['issues','task','taskId'],['issues','milestone','milestoneId']] as const){
 test(`direct ${kind} context from ${source} survives initialization`,async()=>{
  await open('#'+kind+'?linked='+source+'%2F26&in=agentboard')
  await waitFor(()=>expect(asked.some(p=>p.startsWith('/'+kind+'?')&&p.includes(param+'=26'))).toBe(true))
  expect(parseRoute(location.hash)).toEqual({kind,linked:{kind:source,id:26}})
  console.log('Verified: a direct related-work URL loads the named context rather than silently falling back to an unfiltered list.')
 })
}


test('clearing linked issue scope updates the address without discarding the report draft',async()=>{
 await open('#issues?linked=task%2F26&in=agentboard')
 await screen.findByRole('region',{name:'Linked issue filter'})
 fireEvent.click(screen.getByRole('button',{name:'Report issue'}))
 fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Keep this report'}})
 fireEvent.click(screen.getByRole('button',{name:'Clear linked-work filter'}))
 await waitFor(()=>expect(parseRoute(location.hash)).toEqual({kind:'issues'}))
 expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Keep this report')
 expect(screen.queryByRole('region',{name:'Linked issue filter'})).toBeNull()
 console.log('Verified: clearing linked scope updates the shareable address and keeps the open issue report.')
})


test('connection drafts survive section navigation and guard private-message entry',async()=>{
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{
  await open('#connections?in=agentboard')
  const name=await screen.findByLabelText('Name')
  await waitFor(()=>expect(name.closest('fieldset')!.disabled).toBe(false))
  fireEvent.change(name,{target:{value:'Unfinished connection'}})
  location.hash='#agents?in=agentboard'
  await screen.findByRole('heading',{name:'Agents'})
  location.hash='#connections?in=agentboard'
  expect((await screen.findByLabelText('Name') as HTMLInputElement).value).toBe('Unfinished connection')
  fireEvent.click(document.querySelector('.project-trigger')!)
  fireEvent.click(within(screen.getByRole('listbox',{name:'Project'})).getByRole('option',{name:'demo-project'}))
  expect(confirm).toHaveBeenCalled()
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Unfinished connection')
  confirm.mockClear()
  location.hash='#private'
  await waitFor(()=>expect(confirm).toHaveBeenCalled())
  expect(location.hash).toBe('#connections?in=agentboard')
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Unfinished connection')
  console.log('Verified: section navigation retains connection drafts and rejected shell navigation keeps them intact.')
 }finally{confirm.mockRestore()}
})

 test('wiki ownership drafts hide their modal across sections and remain protected by the shell',async()=>{
 await open('#page/onboarding?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Item ownership'}))
 await screen.findByLabelText('Reason')
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Retained wiki ownership reason'}})
 location.hash='#tasks?in=agentboard'
 await screen.findByRole('heading',{name:'Tasks'})
 await waitFor(()=>expect(screen.queryByRole('dialog',{name:'Item ownership'})).toBeNull())
 location.hash='#page/onboarding?in=agentboard'
 await screen.findByRole('dialog',{name:'Item ownership'})
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Retained wiki ownership reason')
 location.hash='#page/releases/0-6-0?in=agentboard'
 await screen.findByText('Save or close the ownership editor before changing this page.')
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Retained wiki ownership reason')
 expect((screen.getByRole('button',{name:'Edit page'}) as HTMLButtonElement).disabled).toBe(true)
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{location.hash='#private';await waitFor(()=>expect(confirm).toHaveBeenCalled());expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Retained wiki ownership reason')}finally{confirm.mockRestore()}
 console.log('Verified: wiki ownership reports dirty state to the shell, suppresses hidden native dialogs and restores reason-only edits.')
 })
 test('a wiki ownership save acknowledges while its parent section is hidden without replaying the write',async()=>{
 let finish!:(value:unknown)=>void;ownershipWrite=new Promise(resolve=>{finish=resolve})
 await open('#page/onboarding?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Item ownership'}))
 await screen.findByLabelText('Reason')
 fireEvent.change(screen.getByLabelText('New owner'),{target:{value:'human:owner'}})
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Transfer while inspecting work'}})
 fireEvent.click(screen.getByRole('button',{name:'Assign first owner'}))
 location.hash='#tasks?in=agentboard';await screen.findByRole('heading',{name:'Tasks'})
 await waitFor(()=>expect(screen.queryByRole('dialog',{name:'Item ownership'})).toBeNull())
 finish({ownerId:'human:owner',version:1,canTransfer:false,notice:'Transfer acknowledged',events:[],historyTruncated:false})
 await waitFor(()=>expect(document.body.textContent).toContain('Transfer acknowledged'))
 location.hash='#page/onboarding?in=agentboard'
 await screen.findByRole('dialog',{name:'Item ownership'})
 expect(screen.getByText('Transfer acknowledged')).toBeTruthy()
 expect(sent.filter(path=>path.startsWith('PUT /ownership/')).length).toBe(1)
 fireEvent.click(screen.getByRole('button',{name:'Close'}))
 expect(screen.queryByRole('dialog',{name:'Item ownership'})).toBeNull()
 console.log('Verified: parent section navigation retains a pending ownership write and its eventual acknowledgement without replay.')
 })
 test('task ownership drafts survive workspace navigation',async()=>{
 await open('#tasks?in=agentboard')
 const row=await waitFor(()=>{const row=document.getElementById('task-26');expect(row).not.toBeNull();return row!})
 fireEvent.click(within(row).getByRole('button',{name:'Details'}))
 const details=await waitFor(()=>{const d=row.querySelector('details.item-ownership');expect(d).not.toBeNull();return d as HTMLDetailsElement});details.open=true;fireEvent(details,new Event('toggle'))
 await screen.findByLabelText('Reason');fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Task ownership survives'}})
 location.hash='#agents?in=agentboard';await screen.findByRole('heading',{name:'Agents'})
 location.hash='#tasks?in=agentboard';await screen.findByRole('heading',{name:'Tasks'})
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Task ownership survives')
 console.log('Verified: ownership pending state retains the Tasks parent while another workspace section is visited.')
 })

 test('task ownership acknowledgement survives settling while another workspace section is active',async()=>{
 let finish!:(value:unknown)=>void;ownershipWrite=new Promise(resolve=>{finish=resolve})
 await open('#tasks?in=agentboard')
 const row=await waitFor(()=>{const row=document.getElementById('task-26');expect(row).not.toBeNull();return row!})
 fireEvent.click(within(row).getByRole('button',{name:'Details'}))
 const details=await waitFor(()=>{const d=row.querySelector('details.item-ownership');expect(d).not.toBeNull();return d as HTMLDetailsElement});details.open=true;fireEvent(details,new Event('toggle'))
 await screen.findByLabelText('Reason');fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Task transfer'}});fireEvent.change(screen.getByLabelText('New owner'),{target:{value:'human:owner'}})
 fireEvent.click(screen.getByRole('button',{name:'Assign first owner'}))
 location.hash='#agents?in=agentboard';await screen.findByRole('heading',{name:'Agents'})
 finish({ownerId:'human:owner',version:1,canTransfer:false,notice:'Hidden task transfer acknowledged',events:[],historyTruncated:false})
 await waitFor(()=>expect(document.body.textContent).toContain('Hidden task transfer acknowledged'))
 location.hash='#tasks?in=agentboard';await screen.findByRole('heading',{name:'Tasks'})
 expect(screen.getByText('Hidden task transfer acknowledged')).toBeTruthy()
 expect(sent.filter(path=>path.startsWith('PUT /ownership/')).length).toBe(1)
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{fireEvent.click(document.querySelector('.project-trigger')!);fireEvent.click(screen.getByRole('option',{name:'demo-project'}));await waitFor(()=>expect(location.hash).toContain('in=demo-project'));expect(confirm).not.toHaveBeenCalled()}finally{confirm.mockRestore()}
 console.log('Verified: a task ownership acknowledgement remains available after settling while Tasks is hidden, without another write or a false unsaved-work prompt.')
 })

 test('flat project settings retain ownership drafts across sections and guard shell changes',async()=>{
 await open('#project-settings/general?in=agentboard')
 await screen.findByRole('heading',{name:'Project settings'})
 const details=screen.getByText('Project ownership').closest('details')!;details.open=true;fireEvent(details,new Event('toggle'))
 await screen.findByLabelText('Reason');fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Retained project owner reason'}})
 fireEvent.click(screen.getByRole('link',{name:'Teams'}))
 fireEvent.click(screen.getByRole('link',{name:'General'}))
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Retained project owner reason')
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{location.hash='#private';await waitFor(()=>expect(confirm).toHaveBeenCalled());expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Retained project owner reason')}finally{confirm.mockRestore()}
 console.log('Verified: flat project settings preserve ownership across sections and report unsaved work to the shell guard.')
 })


test('project mode review remains retained but non-modal outside Board settings without an instruction draft',async()=>{
 await open('#settings?in=agentboard')
 await screen.findByText('Shared test rules')
 fireEvent.click(screen.getByRole('button',{name:'Project mode settings'}))
 const value=(screen.getByRole('combobox',{name:'Dedicated project'}) as HTMLSelectElement).options[1].value
 fireEvent.change(screen.getByRole('combobox',{name:'Dedicated project'}),{target:{value}})
 fireEvent.click(within(document.querySelector('.sidebar') as HTMLElement).getByRole('button',{name:'Agents'}))
 await screen.findByRole('heading',{name:'Agents'})
 expect(screen.queryByRole('dialog',{name:'Project mode'})).toBeNull()
 fireEvent.click(within(document.querySelector('.sidebar') as HTMLElement).getByRole('button',{name:'Board settings'}))
 expect((screen.getByRole('combobox',{name:'Dedicated project'}) as HTMLSelectElement).value).toBe(value)
 console.log('Verified: the shell retains project mode independently of shared instruction drafts and suspends the hidden modal.')
})


test.each(['codex','claude'] as const)('worker setup %s draft survives workspace navigation and guards project replacement until discarded',async harness=>{
 await open('#agents?in=agentboard')
 fireEvent.click(await screen.findByRole('button',{name:'Add worker'}))
 fireEvent.change(screen.getByRole('combobox',{name:'Worker harness'}),{target:{value:harness}})
 fireEvent.change(screen.getByRole('textbox',{name:'Permitted work and limits'}),{target:{value:'Retained setup scope'}})
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:/^Tasks/}))
 await screen.findByRole('button',{name:'New task'})
 expect(screen.queryByRole('textbox',{name:'Permitted work and limits'})).toBeNull()
 fireEvent.click(within(document.querySelector('aside')!).getByRole('button',{name:'Agents'}))
 if(!screen.queryByRole('textbox',{name:'Permitted work and limits'}))fireEvent.click(await screen.findByRole('button',{name:'Add worker'}))
 expect((screen.getByRole('combobox',{name:'Worker harness'}) as HTMLSelectElement).value).toBe(harness)
 expect((screen.getByRole('textbox',{name:'Permitted work and limits'}) as HTMLTextAreaElement).value).toBe('Retained setup scope')
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 expect(confirm).toHaveBeenCalledWith('Discard unsaved changes and switch projects?')
 fireEvent.click(screen.getByRole('button',{name:'Discard setup drafts'}))
 confirm.mockClear()
 fireEvent.click(document.querySelector('.project-trigger')!)
 fireEvent.click(screen.getByRole('option',{name:'demo-project'}))
 await waitFor(()=>expect(document.querySelector('.project-current')?.textContent).toContain('demo-project'))
 expect(confirm).not.toHaveBeenCalled()
 confirm.mockRestore()
 console.log('Verified: '+harness+' setup scope survives parent navigation, guards project replacement and clears only through explicit discard; no host setup runs.')
})


test('a focused agent route can open another visible agent instructions section',async()=>{
 secondInstructionAgent=true
 await open('#agent/agent-two?in=agentboard')
 await screen.findByRole('heading',{name:'agent-other'})
 const other=document.getElementById('agent-agent-other')!
 fireEvent.click(within(other).getByRole('button',{name:'Details / edit'}))
 fireEvent.click(within(other).getByRole('link',{name:'Instructions'}))
 await screen.findByRole('heading',{name:'Instructions for agent-other'})
 await waitFor(()=>expect(parseRoute(location.hash)).toEqual({kind:'agent',target:'agent-other',section:'instructions'}))
 expect(asked.some(path=>path.includes('/instructions/effective?agentId=agent-other'))).toBe(true)
 expect(screen.queryByRole('dialog',{name:'Instructions for agent-other'})).toBeNull()
 console.log('Verified: candidate focused-agent access remains available through the flat routed Instructions section without a hidden portal.')
})
