import * as markdownDownloads from './markdownDownload'
// What a page says it was checked against, as a reader meets it.
//
// `manuals` made staleness computable -- `meta.verifiedAgainst` on the page, `GET /version` beside it --
// and then left the computing to whoever went looking, which is never the person reading the page and
// believing it. These tests are about the moment of trust rather than about the arithmetic: the failures
// they guard against all render as a perfectly ordinary, perfectly calm wiki page. A marker that is
// simply not drawn. A page nobody ever checked wearing the same silence as one checked this morning. A
// board that does not know its own version letting the client invent a verdict anyway. None of them is a
// crash, a type error or a lint, and every one of them is the convention quietly going back to paperwork.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { Wiki } from './Wiki'
import { ApiError } from './api'
import type { Api, BoardVersion, Meta, WikiSummary } from './api'

const page = (path: string, title: string, meta?: Meta): WikiSummary => ({
  path, title, version: 4, updatedBy: 'coordinator', updatedAt: '2026-09-18T10:00:00.000Z',
  movedTo: null, deletedAt: null, deletedBy: null, action: 'save', tags: ['manual'], meta: meta ?? null,
})

/**
 * Two pages in every fixture, and that pairing is the point of most of these tests.
 *
 * `How to` is a manual carrying a marker. `Orion brief` is an ordinary page that carries none and was
 * never meant to -- most of a real wiki looks like this one -- so it is the control for every claim
 * about what an unmarked page is and is not told.
 */
const MARKED = 'projects/orion/manual/how-to'
const UNMARKED = 'projects/orion/brief'

/** `version` is what `GET /version` answers, or an Error for a board that will not answer at all. */
function board(marker: Meta | undefined, version: BoardVersion | Error): Api {
  const pages = [page(MARKED, 'How to', marker), page(UNMARKED, 'Orion brief')]
  return (async (path: string) => {
    if (path.startsWith('/version')) { if (version instanceof Error) throw version; return version }
    if (path.startsWith('/wiki/page')) {
      const wanted = new URLSearchParams(path.split('?')[1] ?? '').get('path') ?? ''
      const row = pages.find(p => p.path === wanted)
      if (!row) throw new ApiError('Not Found', 404)
      return { ...row, markdown: 'How this works today.', references: null }
    }
    return { items: pages, nextCursor: null, hasMore: false }
  }) as Api
}

const running = (version: string): BoardVersion =>
  ({ version, schema: 32, deployedAt: '2026-09-12T23:32:02.794Z', releaseNotes: 'releases/0-6-0' })

/** Renders the wiki and opens one page by clicking it in the tree, which is how a reader arrives. */
async function open(api: Api, title: string) {
  render(<Wiki api={api} identity="example-user" caller={null} change={null} tick={0}/>)
  await screen.findByLabelText('Expand projects')
  fireEvent.click(screen.getByRole('button', {name:'Expand all'}))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }))
  await waitFor(() => expect(document.querySelector('.document-meta')).not.toBeNull())
  return document.querySelector('.document-meta')!
}

/** The byline, which is where the line lives and therefore the only place worth reading it from. */
const byline = () => document.querySelector('.document-meta')!.textContent ?? ''

/// Nothing anywhere in this may call a page stale, out of date, old or wrong. The marker is
/// self-reported and the board verifies none of it, and a version is a coarse signal by the
/// convention's own admission -- a release that changed nothing about a page still ages its marker. A
/// verdict is the failure mode that ends this feature: a reader who is told twice that a page is stale
/// and finds it correct both times has learned to skip the line before the release that breaks it.
const VERDICTS = /\b(stale|outdated|out of date|obsolete|old|wrong|warning|error|invalid)\b/i

afterEach(cleanup)

/// THE CASE THE CONVENTION WAS INVENTED FOR, and the pairing that carries it. A page checked against
/// 0.4.0 on a board running 0.6.0 has told the reader exactly what they needed to know, and until this
/// line existed it told only whoever thought to call two endpoints and compare them by hand.
///
/// The unmarked page in the same run is not a control for tidiness. Decided before this was written: a
/// page with no marker is UNCLAIMED, not stale. Nobody has said they checked it, which is a weaker
/// statement than somebody saying they checked it against something old, and the two must not render
/// the same. Most of this wiki is briefs and decisions that were never meant to carry a marker, so a
/// line on all of them would be an accusation against the whole wiki with the one meaningful case lost
/// inside it.
test('a page checked against an older release names both versions, and an unmarked page is not accused', async () => {
  const api = board({ verifiedAgainst: '0.4.0', verifiedOn: '2026-09-18' }, running('0.6.0'))
  await open(api, 'How to')

  expect(byline(), 'the version the page claims it was checked against').toContain('0.4.0')
  expect(byline(), 'and the version the reader is actually running, so both are on screen at once').toContain('0.6.0')
  expect(byline(), 'stated, not judged').not.toMatch(VERDICTS)
  // Beside who last edited it and when. A banner above the content is the obvious place and the one a
  // reader learns to skip, and this view already spends four banners on things that HAPPENED.
  expect(byline()).toContain('Updated by coordinator')
  expect(document.querySelector('.document-body > .notice'), 'and it interrupts nothing').toBeNull()

  fireEvent.click(screen.getByRole('button', { name: /Orion brief/ }))
  await screen.findByRole('heading', { name: 'Orion brief' })
  expect(byline(), 'an unmarked page is unclaimed, and nothing is said on its behalf either way')
    .not.toContain('Checked against')
  console.log('Verified: a page checked against an older release names both versions; an unmarked page says nothing.')
})

/// THE OTHER HALF OF THAT DECISION, and the one it is easy to get wrong by doing nothing. If a page
/// whose marker matches the running version also rendered nothing, then "somebody checked this against
/// exactly what you are running" and "nobody has ever claimed to check this" would arrive looking
/// identical -- and the unclaimed page would be wearing a clean bill of health nobody gave it. Silence
/// is reserved for the page that makes no claim.
test('a page checked against the running release says so, so silence can keep meaning unclaimed', async () => {
  await open(board({ verifiedAgainst: '0.6.0' }, running('0.6.0')), 'How to')

  expect(byline()).toContain('Checked against 0.6.0')
  expect(byline(), 'and says it is the one running, rather than leaving the reader to compare').toContain('the version running here')
  expect(byline()).not.toMatch(VERDICTS)
  console.log('Verified: a current marker is stated out loud, so an unmarked page cannot inherit its reassurance.')
})

/// `GET /version` answers the literal string `unknown` when the assembly carries no informational
/// version -- api.ts says so, and version.ts returns null rather than guessing for exactly this. The
/// client must not turn a board that does not know its own version into a verdict about a page. Saying
/// nothing is equally wrong: it would render as "no marker", which is the opposite claim.
test('a board that does not report a version yields no verdict, and does not fall silent either', async () => {
  await open(board({ verifiedAgainst: '0.4.0' }, running('unknown')), 'How to')

  expect(byline(), 'the page\'s claim survives; only the comparison is missing').toContain('Checked against 0.4.0')
  expect(byline(), 'and the reader is told which half is missing').toContain('does not report a version to compare it with')
  expect(byline(), 'never a comparison against the string `unknown`').not.toContain('running unknown')
  expect(byline()).not.toMatch(VERDICTS)
  console.log('Verified: an unreadable board version names the missing half instead of inventing a comparison.')
})

/// The mirror case, plus the board that will not answer at all. A marker nobody can parse -- a branch,
/// a date, a commit -- is still a claim the page is making, and naming both sides is the whole of what
/// was asked for. And a `/version` that fails must cost the comparison, never the page: a wiki that
/// showed an error box because it could not fetch a version would have paid far more than this line is
/// worth.
test('an unreadable marker is named rather than judged, and a board that will not answer costs only the comparison', async () => {
  await open(board({ verifiedAgainst: 'main' }, running('0.6.0')), 'How to')
  expect(byline(), 'both sides named').toContain('Checked against main')
  expect(byline()).toContain('this board is running 0.6.0')
  expect(byline(), 'and no claim about which of the two is ahead').not.toMatch(VERDICTS)
  cleanup()

  await open(board({ verifiedAgainst: '0.4.0' }, new ApiError('Not Found', 404)), 'How to')
  expect(byline(), 'the page still states what it was checked against').toContain('Checked against 0.4.0')
  expect(byline(), 'and claims nothing at all about the board').not.toContain('this board')
  expect(document.querySelector('.error'), 'a missing version is not an error a reader has to see').toBeNull()
  expect(screen.getByText('How this works today.'), 'and the page is readable throughout').toBeDefined()
  console.log('Verified: an unreadable marker gets no verdict, and an unreachable /version costs only the comparison.')
})


test('wiki download exports the displayed saved revision', async () => {
  const spy = vi.spyOn(markdownDownloads, 'downloadMarkdown').mockImplementation(() => {})
  try {
    await open(board(undefined, running('0.5.0')), 'How to')
    fireEvent.click(screen.getByRole('button', { name: 'Download Markdown' }))
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0][0].filename).toContain('-v4.md')
    expect(spy.mock.calls[0][0].text).toContain('How this works today.')
    console.log('Verified: wiki download uses the displayed saved revision.')
  } finally { spy.mockRestore() }
})


test('wiki ownership is a toolbar dialog and loads ownership only when requested',async()=>{
 const original=HTMLDialogElement.prototype.showModal,originalClose=HTMLDialogElement.prototype.close
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')}
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open')}
 const source=board(undefined,running('0.5.0'))
 const api=vi.fn(async(path:string,...args:unknown[])=>{
   if(path.startsWith('/ownership/wiki'))return {ownerId:null,version:0,canTransfer:false,notice:'Accountability only',events:[]}
   if(path==='/ownership/actors')return []
   return source(path,...args as [])
 }) as unknown as Api
 try{
   await open(api,'Orion brief')
   expect(document.querySelector('.item-ownership')).toBeNull()
   expect(screen.queryByRole('dialog')).toBeNull()
   const button=screen.getByRole('button',{name:'Item ownership'})
   expect(button.closest('.document-toolbar')).toBeTruthy()
   fireEvent.click(button)
   expect(screen.getByRole('dialog',{name:'Item ownership'})).toBeTruthy()
   await screen.findByText('Not assigned')
   expect(api).toHaveBeenCalledWith('/ownership/wiki?id=projects%2Forion%2Fbrief')
   fireEvent.click(screen.getByRole('button',{name:'Close'}))
   expect(screen.queryByRole('dialog')).toBeNull()
   console.log('Verified: ownership opens from the wiki toolbar with the current page identity and closes without an inline panel.')
 }finally{HTMLDialogElement.prototype.showModal=original;HTMLDialogElement.prototype.close=originalClose}
})


test('starter filter intersects the scoped tree and recovers from a failed selection read',async()=>{
 const source=board(undefined,running('0.5.0'));let fail=true
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
   if(path==='/wiki/starter-selection/included'){
     if(fail)throw new Error('Selection unavailable')
     return {paths:[UNMARKED,'projects/elsewhere/guide']}
   }
   return source(path,init)
 }) as unknown as Api
 await open(api,'Orion brief')
 fireEvent.click(screen.getByLabelText('Included in starter wiki only'))
 await screen.findByText(/Selection unavailable/)
 expect(screen.queryByText('No included pages in this view.')).toBeNull()
 fail=false;fireEvent.click(screen.getByRole('button',{name:'Retry starter filter'}))
 await waitFor(()=>expect(screen.queryByRole('button',{name:'How to'})).toBeNull())
 await screen.findByRole('button',{name:'Orion brief'})
 expect(screen.queryByText('elsewhere')).toBeNull()
 fireEvent.click(screen.getByLabelText('Included in starter wiki only'))
 expect(screen.getByRole('button',{name:'How to'})).toBeTruthy()
 console.log('Verified: included-only navigation intersects scoped pages, distinguishes errors from empty results, and restores the full tree.')
})

test('wiki tree navigation pushes once while canonical redirects replace and route reads add no entry',async()=>{
 const rows=[page('one','First page'),page('old','Old location'),page('two','Second page')]
 const api=(async(path:string)=>{
  if(path.startsWith('/wiki/page')){const wanted=new URLSearchParams(path.split('?')[1]).get('path');return {...rows.find(row=>row.path===wanted),movedTo:wanted==='old'?'two':null,markdown:'Synthetic content',references:null}}
  if(path==='/version')return running('0.6.0')
  return {items:rows,hasMore:false,nextCursor:null}
 }) as Api
 const opened=vi.fn()
 const props={api,identity:'reader',caller:null,change:null,tick:0,onOpen:opened}
 const view=render(<Wiki {...props} goTo={{path:'one'}}/>)
 await screen.findByRole('heading',{name:'First page'})
 expect(opened).toHaveBeenLastCalledWith('one','replace')
 opened.mockClear()
 fireEvent.click(screen.getByRole('button',{name:/Old location/}))
 await screen.findByRole('heading',{name:'Second page'})
 expect(opened.mock.calls).toEqual([['old','push'],['two','replace']])
 opened.mockClear()
 view.rerender(<Wiki {...props} goTo={{path:'one'}}/>)
 await screen.findByRole('heading',{name:'First page'})
 expect(opened.mock.calls).toEqual([['one','replace']])
 console.log('Verified: a tree destination adds one history entry, redirects canonicalize that entry, and routed Back reads never add entries.')
})

test('a newer wiki route wins over an older pending page response',async()=>{
 let resolve!:(value:unknown)=>void
 const pending=new Promise(yes=>resolve=yes)
 const api=(async(path:string)=>{
  if(path.includes('path=slow'))return pending
  if(path.includes('path=fast'))return {...page('fast','New destination'),markdown:'New content',references:null}
  if(path==='/version')return running('0.6.0')
  return {items:[],hasMore:false,nextCursor:null}
 }) as Api
 const props={api,identity:'reader',caller:null,change:null,tick:0}
 const view=render(<Wiki {...props} goTo={{path:'slow'}}/>)
 view.rerender(<Wiki {...props} goTo={{path:'fast'}}/>)
 await screen.findByRole('heading',{name:'New destination'})
 await act(async()=>resolve({...page('slow','Obsolete destination'),markdown:'Old content',references:null}))
 expect(screen.queryByRole('heading',{name:'Obsolete destination'})).toBeNull()
 expect(screen.getByRole('heading',{name:'New destination'})).toBeTruthy()
 console.log('Verified: Back or a new route during an in-flight read cannot be ignored or overwritten by its obsolete response.')
})

test('declining a routed wiki change retains the draft and reports its actual page for URL repair',async()=>{
 const api=board(undefined,running('0.6.0')),opened=vi.fn()
 const props={api,identity:'reader',caller:null,change:null,tick:0,onOpen:opened}
 const view=render(<Wiki {...props} goTo={{path:MARKED}}/>)
 await screen.findByRole('heading',{name:'How to'})
 fireEvent.click(screen.getByRole('button',{name:'Edit page'}))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Retained draft'}})
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{
  opened.mockClear()
  view.rerender(<Wiki {...props} goTo={{path:UNMARKED}}/>)
  await waitFor(()=>expect(confirm).toHaveBeenCalled())
  expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('Retained draft')
  expect(opened).toHaveBeenLastCalledWith(MARKED,'replace')
  console.log('Verified: rejecting a routed page change keeps the draft and canonical visible-page URL; it makes no full history-stack restoration claim.')
 }finally{confirm.mockRestore()}
})

test('starting a new wiki draft invalidates an older page read',async()=>{
 let resolve!:(value:unknown)=>void
 const pending=new Promise(yes=>resolve=yes)
 const api=(async(path:string)=>path.startsWith('/wiki/page')?pending:path==='/version'?running('0.6.0'):{items:[],hasMore:false,nextCursor:null}) as Api
 render(<Wiki api={api} identity="reader" caller={null} change={null} tick={0} goTo={{path:'slow'}}/>)
 fireEvent.click(screen.getByRole('button',{name:/New page/}))
 fireEvent.change(screen.getByLabelText('Page title'),{target:{value:'My new draft'}})
 await act(async()=>resolve({...page('slow','Old response'),markdown:'Old content',references:null}))
 expect((screen.getByLabelText('Page title') as HTMLInputElement).value).toBe('My new draft')
 expect(screen.queryByRole('heading',{name:'Old response'})).toBeNull()
 console.log('Verified: starting a new page cancels the effect of an earlier read and preserves the unsaved draft.')
})
