// Rendering a board-wide search. The server decides what matched and in what order; this file only
// decides what the answer looks like, so these tests are about the four ways a search UI lies without
// meaning to: interpreting a snippet it was handed, blending two ranking scales into one list, showing
// its own page size as a count, and rendering "we did not understand you" as an empty board.
import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Results, Snippet, asReference, markedSegments } from './Search'
import type { SearchGroup, SearchHit, SearchResults } from './api'

afterEach(cleanup)

/** The two characters `SearchStore.MarkStart`/`MarkEnd` emit. Spelled out here rather than imported,
 *  because a test that read the constant from the code it is testing would agree with a typo. */
const S = '\u0002'
const E = '\u0003'

const hit = (over: Partial<SearchHit> = {}): SearchHit => ({
  kind: 'task', target: '26', token: '#26', title: 'Wire the settings page',
  snippet: 'A body that mentions ' + S + 'lease' + E + ' once.', rank: 0.42,
  at: '2026-09-12T23:32:02.794Z', context: 'engineering', project: 'agentboard', state: 'open', ...over,
})
const group = (kind: string, total: number, items: SearchHit[]): SearchGroup => ({ kind, total, items })
const answer = (groups: SearchGroup[], over: Partial<SearchResults> = {}): SearchResults =>
  ({ query: 'lease', interpreted: "'lease'", groups, ...over })

/** The view, with a query already typed and an answer already back. */
const show = (results: SearchResults | null, over: Partial<Parameters<typeof Results>[0]> = {}) =>
  render(<Results term="lease" results={results} searching={false} error="" kind=""
    onKind={() => {}} {...over}/>)

/// THE RULE THE WHOLE WIRE FORMAT EXISTS FOR. A snippet is a slice of bodies that agents wrote, agents
/// post code, and `references.test.tsx` already pins that a body which looks like markup is displayed
/// rather than interpreted. If this view parsed its snippet, search would be the one screen on the board
/// where that stops being true -- and it would stop being true for a string the searcher does not
/// control, which turns a formatting decision into a security one.
test('a snippet that looks like markup is shown as text, and only the delimited match is marked', () => {
  const snippet = 'Fix <script>alert(1)</script> and ' + S + '<b>lease</b>' + E + ' in **bold**.'
  const { container } = show(answer([group('task', 1, [hit({ snippet })])]))
  expect(container.querySelector('script'), 'nothing in a snippet is parsed into an element').toBeNull()
  expect(container.querySelector('b')).toBeNull()
  expect(container.querySelector('.hit-snippet')!.textContent,
    'every character survives, minus the two delimiters that were never content')
    .toBe('Fix <script>alert(1)</script> and <b>lease</b> in **bold**.')
  const marks = container.querySelectorAll('mark')
  expect(marks.length, 'the match is marked by the client, from the delimiters').toBe(1)
  expect(marks[0].textContent).toBe('<b>lease</b>')
  console.log('Verified: a markup-shaped snippet renders literally, and the match is marked as an element.')
})

/// A snippet is a protocol string from end to end, unlike a body: nothing in it is the searcher's own
/// text untouched. A delimiter with no partner is therefore residue, and an invisible control character
/// on screen is worse than a missing highlight -- it is a character nobody can see, delete or explain.
test('an unpaired delimiter is dropped rather than rendered as an invisible character', () => {
  expect(markedSegments('half ' + S + 'open').map(s => s.text).join('')).toBe('half open')
  expect(markedSegments('half ' + S + 'open').some(s => s.match), 'and nothing is marked on a guess').toBe(false)
  const { container } = render(<Snippet text={'a' + E + 'b'}/>)
  expect(container.textContent).toBe('ab')
  expect(container.querySelector('mark')).toBeNull()
  console.log('Verified: a lone delimiter leaves the text readable and marks nothing.')
})

/// RANK IS COMPARABLE ONLY WITHIN A KIND, which is the entire reason the API groups rather than returning
/// one list. A task and a page weight a title above a body; a message cannot, because the closest thing it
/// has to a title is a sender. Sorting or merging here would undo that decision and put two numbers that
/// measure different things in one order -- and it would look like an improvement while doing it.
test('the groups are rendered in the order they arrived, never merged or re-sorted', () => {
  // Messages arrive last and rank highest. A view that sorted by rank would lift them to the top; a view
  // that merged would produce one list and lose the two headings.
  const given = [
    group('task', 1, [hit({ rank: 0.02 })]),
    group('page', 1, [hit({ kind: 'page', target: 'onboarding', token: '/onboarding', title: 'Onboarding', rank: 0.05, state: null })]),
    group('message', 1, [hit({ kind: 'message', target: '109', token: '^109', title: 'agent-three', rank: 0.99, state: null })]),
  ]
  const { container, unmount } = show(answer(given))
  const sections = [...container.querySelectorAll('section.hit-group')]
  expect(sections.map(s => s.getAttribute('aria-label')), 'one section per group, in the response order')
    .toEqual(['Tasks', 'Wiki pages', 'Messages'])
  expect(sections.map(s => s.querySelectorAll('article.hit').length),
    'and every hit stays inside its own group, so there is no combined list to read').toEqual([1, 1, 1])
  expect(sections[2].textContent, 'the highest-ranked hit on the page is still last, because it is a message')
    .toContain('agent-three')
  unmount()

  // The same payload in a different order comes out in THAT order: what is rendered is the response,
  // not a preference of this file's. A view with a sort of its own would return the same page twice.
  const { container: again } = show(answer([given[2], given[0]]))
  expect([...again.querySelectorAll('section.hit-group')].map(s => s.getAttribute('aria-label')))
    .toEqual(['Messages', 'Tasks'])
  console.log('Verified: groups render in the server’s order, one section each, never blended or sorted.')
})

/// `total` is how many matched; `items.length` is how many came back under the limit. A count that
/// silently meant "ten" is the least useful honest-looking number available -- the searcher stops
/// looking, believing they have seen everything.
test('a group says “showing N of M” when they differ, and says nothing of the sort when they do not', () => {
  const ten = Array.from({ length: 10 }, (_, i) => hit({ target: String(i), token: '#' + i }))
  const { container, unmount } = show(answer([group('task', 43, ten)]))
  expect(screen.getByText('Showing 10 of 43 matching tasks')).toBeDefined()
  expect(container.querySelectorAll('article.hit').length, 'ten came back, and ten are shown').toBe(10)
  unmount()

  const { container: exact } = show(answer([group('task', 2, [hit({ target: '1', token: '#1' }), hit({ target: '2', token: '#2' })])]))
  expect(screen.getByText('2 matching tasks')).toBeDefined()
  expect(exact.textContent, 'nothing was held back, so nothing claims it was').not.toMatch(/Showing \d+ of/)
  console.log('Verified: a truncated group reports the total it came from; a complete one does not pretend to be one.')
})

/// "We did not understand you" and "nothing matched" are different answers, and websearch_to_tsquery
/// drops punctuation silently -- so "???" and "c++" arrive looking like ordinary searches and come back
/// looking like an empty board. A reader who cannot tell them apart stops searching, having concluded
/// something false about the board rather than something true about their query.
test('a query that parsed to nothing is a visibly different answer from one that matched nothing', () => {
  const { container: parsed, unmount } = show(answer([], { interpreted: '' }), { term: '???' })
  expect(parsed.textContent).toContain('Nothing in “???” is a searchable word')
  expect(parsed.textContent, 'and it says the board never looked, which is the whole distinction')
    .toContain('never got as far as looking')
  expect(parsed.querySelector('.parsed-to-nothing'), 'it is its own state, not the empty-results one').not.toBeNull()
  expect(parsed.querySelector('.matched-nothing')).toBeNull()
  unmount()

  const { container: empty } = show(answer([]))
  expect(empty.querySelector('.matched-nothing'), 'this one did look').not.toBeNull()
  expect(empty.querySelector('.parsed-to-nothing')).toBeNull()
  expect(empty.textContent).toContain('nothing matched')
  expect(empty.textContent, 'and it reports what the board made of the query').toContain("'lease'")
  console.log('Verified: an unparseable query and an unmatched one produce two different screens.')
})

/// There is no stemming, deliberately: the index is built with the `simple` configuration because ids,
/// paths and channel names are identifiers rather than English. That is a limitation a searcher meets
/// within minutes, and one that reads as a broken index unless the screen says otherwise.
test('the unstemmed index is stated on the screen where a searcher will hit it', () => {
  const { container, unmount } = show(answer([group('task', 1, [hit()])]))
  expect(container.textContent, 'beside the results, where a thin set of hits needs explaining')
    .toContain('“deploy” does not find “deployed”')
  unmount()
  const { container: empty } = show(answer([]))
  expect(empty.textContent, 'and in the empty state, which is where it is actually needed')
    .toContain('“deploy” does not find “deployed”')
  console.log('Verified: the no-stemming limit is discoverable in the UI rather than mysterious.')
})

/// A hit IS a reference -- same kind, same target, same sigil spelling -- which is why this view needs no
/// navigation of its own. The chip is rendered by `references.tsx`, so a result looks and behaves exactly
/// like the `#26` in a message body, and App.tsx's `follow` does the rest.
test('a hit is opened through the reference vocabulary, not through a second navigation', () => {
  const page = hit({ kind: 'page', target: 'onboarding/working-together', token: '/onboarding/working-together',
    title: 'Working together', context: 'onboarding/working-together', state: null })
  expect(asReference(page), 'a hit maps to a reference with nothing invented')
    .toEqual({ kind: 'page', token: '/onboarding/working-together', target: 'onboarding/working-together',
      exists: true, label: 'Working together' })

  const followed: string[] = []
  show(answer([group('page', 1, [page])]), { onNavigate: r => followed.push(r.kind + '/' + r.target) })
  const chip = screen.getByText('/onboarding/working-together')
  expect(chip.tagName, 'the token renders as the same anchor a chip in a message does').toBe('A')
  expect(chip.getAttribute('href')).toBe('#page/onboarding/working-together')
  fireEvent.click(screen.getByText('Working together'))
  expect(followed, 'and the title opens it through the same handler').toEqual(['page/onboarding/working-together'])
  console.log('Verified: a hit is a BoardReference and opens through the existing navigation.')
})

/// A server that learns a fourth kind must not look to an older client like a board with fewer matches.
/// Dropping what this build has no heading for would be exactly that, and silently.
test('a kind this build has never heard of is still shown, under its own name', () => {
  const { container } = show(answer([group('artifact', 1, [hit({ kind: 'artifact', target: 'a1', token: '!a1' })])]))
  expect(container.querySelector('section.hit-group')!.getAttribute('aria-label')).toBe('artifact')
  expect(screen.getByText('1 match')).toBeDefined()
  console.log('Verified: an unknown kind renders under its own name rather than vanishing.')
})

/// `?project=` organises and never hides, and the server hands back the count it left out precisely so a
/// client can say so. Silence here would tell the reader the board is smaller than it is.
test('what a project scope left out is reported as a number, not omitted', () => {
  const { container } = show(answer([group('task', 1, [hit()])],
    { scope: { project: 'agentboard', visibility: 'shared', excludedMatches: 12 } }))
  expect(container.textContent).toContain('12 further')
  expect(container.textContent).toContain('never hide')
  console.log('Verified: matches outside the selected project are counted on screen rather than dropped.')
})

test('exact reference hits explain their project and use normal task navigation', () => {
  const onNavigate = vi.fn()
  const exact = hit({ exact: true, project: 'local-ai', title: 'Explicit task' })
  show(answer([group('task', 1, [exact])]), { term: exact.token, onNavigate })
  expect(screen.getByText('Exact reference')).toBeTruthy()
  expect(screen.getByText(/Project: local-ai/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Explicit task' }))
  expect(onNavigate).toHaveBeenCalledWith(asReference(exact))
  console.log('Verified: exact references identify their project and navigate as ordinary board references.')
})


test('milestone results navigate with milestone identity and expose a distinct status explanation', () => {
  const onNavigate = vi.fn(), onKind = vi.fn()
  const milestone = hit({kind:'milestone',target:'7',token:'milestone:7',title:'First release',state:'active'})
  show(answer([group('milestone',1,[milestone])]), {onNavigate,onKind})
  expect(screen.getByRole('region', {name:'Milestones'})).toBeTruthy()
  expect(screen.getByText('1 matching milestone')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', {name:'First release'}))
  expect(onNavigate).toHaveBeenCalledWith({kind:'milestone',target:'7',token:'milestone:7',label:'First release',exists:true})
  expect(screen.getByText('active').getAttribute('title')).toContain('does not automatically accept')
  fireEvent.click(screen.getByRole('button', {name:'Milestones'}))
  expect(onKind).toHaveBeenCalledWith('milestone')
  console.log('Verified: milestone search keeps canonical identity, kind filtering and explicit acceptance semantics')
})

test('search results disclose query interpretation without hiding excluded scope counts',()=>{
 const {container}=show(answer([],{scope:{project:'agentboard',visibility:'shared',excludedMatches:4}}),{scopeLabel:'Project: AgentBoard'})
 const help=screen.getByText('How this query was understood').closest('details')!
 expect(help.open).toBe(false)
 expect(help.textContent).toContain("'lease'")
 expect(screen.getByRole('status').closest('details')).toBeNull()
 expect(screen.getByRole('status').textContent).toContain('4 further matches')
 expect(container.querySelector('.matched-nothing')?.textContent).toContain('Project: AgentBoard was searched')
 console.log('Verified: parser details are optional, scope exclusions remain visible, and empty results name the selected scope.')
})
