// The fragment grammar. These tests are about the two ways a shareable link fails silently: naming
// something the app then opens as if it were something else, and naming nothing at all while the app
// shows an ordinary-looking view. Both leave the reader believing they have seen what they were sent.
import { expect, test } from 'vitest'
import { parseProject, parseRoute, parseTerm, routeHref, toRoute, unopenable } from './route'

test('worker URLs preserve identity and scope and reject malformed agent IDs', () => {
  const route = {kind:'worker',target:'codex-worker-1'} as const
  const href = routeHref(route, 'agentboard')
  expect(parseRoute(href)).toEqual(route)
  expect(parseProject(href)).toBe('agentboard')
  for (const bad of ['#worker', '#worker/', '#worker/a/b', '#worker/a%20b']) expect(parseRoute(bad)).toBeNull()
  console.log('Verified: worker links round-trip identity and scope and reject malformed IDs.')
})

test('milestone links preserve identity and project scope without colliding with task IDs', () => {
  for (const scope of ['demo-project', '', undefined]) {
    const route = {kind:'milestone',target:'42'} as const
    const href = routeHref(route,scope)
    expect(parseRoute(href)).toEqual(route)
    expect(parseProject(href)).toBe(scope)
    expect(unopenable(href)).toBe('')
  }
  expect(parseRoute('#milestones?in=demo-project')).toEqual({kind:'milestones'})
  expect(parseRoute('#task/42')).toEqual({kind:'task',target:'42'})
  for (const bad of ['#milestone','#milestone/','#milestone/0','#milestone/-1','#milestone/2.5','#milestone/abc','#milestone/1234567890123456','#milestones/42']) expect(parseRoute(bad),bad).toBeNull()
  console.log('Verified: milestone detail/list links round-trip project scope, preserve task identity and reject malformed IDs.')
})

test('a fragment names the same things a board reference does', () => {
  expect(parseRoute('#task/26')).toEqual({ kind: 'task', target: '26' })
  expect(parseRoute('#message/109')).toEqual({ kind: 'message', target: '109' })
  expect(parseRoute('#channel/general')).toEqual({ kind: 'channel', target: 'general' })
  expect(parseRoute('#page/onboarding')).toEqual({ kind: 'page', target: 'onboarding' })
  expect(parseRoute('#agent/agent-three')).toEqual({ kind: 'agent', target: 'agent-three' })
  // The views that are not a thing, so they carry no target.
  expect(parseRoute('#tasks')).toEqual({ kind: 'tasks' })
  expect(parseRoute('#questions')).toEqual({ kind: 'questions' })
  console.log('Verified: every reachable kind, and every targetless view, parses to exactly one route.')
})

/// A wiki path is made of slashes, so splitting on all of them would turn one page into a kind and a
/// remainder -- and `#page/onboarding/working-together` would open `onboarding` instead, which is a
/// real page and therefore the worst possible wrong answer.
test('a wiki path keeps every slash it was written with', () => {
  expect(parseRoute('#page/onboarding/working-together')).toEqual({ kind: 'page', target: 'onboarding/working-together' })
  expect(routeHref({ kind: 'page', target: 'onboarding/working-together' })).toBe('#page/onboarding/working-together')
  console.log('Verified: a nested wiki path survives the fragment intact in both directions.')
})

/// Refusing is the whole point. A route this file invented from a half-readable fragment would send the
/// reader to a view that looks like it worked, and App.tsx can only say "this link names nothing" about
/// a fragment that was refused here.
test('a fragment that does not name something is refused rather than guessed at', () => {
  for (const hash of ['', '#', '#task', '#task/', '#task/abc', '#task/0', '#task/-1', '#message/12.5',
    '#nonsense/1', '#tasks/26', '#page/'])
    expect(parseRoute(hash), hash).toBeNull()
  console.log('Verified: an empty, partial or malformed fragment yields no route at all.')
})

test('a fragment that names nothing leaves a sentence for the person who was sent it', () => {
  expect(unopenable('')).toBe('')
  expect(unopenable('#channel/general')).toBe('')
  expect(unopenable('#task/abc')).toContain('does not name anything on this board')
  // ...and quotes the link back, so the reader can see which part of it is wrong.
  expect(unopenable('#task/abc')).toContain('#task/abc')
  console.log('Verified: an unopenable fragment produces a sentence, and a good one produces silence.')
})

test('team links use the server identifier shape and name a reachable directory entry',()=>{
 expect(parseRoute('#team/engineering')).toEqual({kind:'team',target:'engineering'})
 expect(unopenable('#team/engineering')).toBe('')
 expect(parseRoute('#team/'+ 'a'.repeat(64))).not.toBeNull()
 for(const id of ['', 'a'.repeat(65), 'Bad_team', 'dev/members'])expect(parseRoute('#team/'+id)).toBeNull()
 console.log('Verified: team links accept the server’s 64-character ID shape and reject unknown submenus or malformed IDs.')
})

/// An agent was on that list only because this client had nowhere to send a reader, which is a fact
/// about the app rather than about the reference -- and it stopped being true when the overview landed.
/// The one-letter distinction is the same one `#task/26` and `#tasks` already make: a row, or the list
/// the row lives on.
test('an agent is an openable thing, and the roster is the place its row lives on', () => {
  expect(parseRoute('#agent/agent-three')).toEqual({ kind: 'agent', target: 'agent-three' })
  expect(parseRoute('#agents')).toEqual({ kind: 'agents' })
  expect(unopenable('#agent/agent-three'), 'no longer a link this client refuses').toBe('')
  // The server's own id shape, copied: a fragment naming something the board could never have issued
  // is refused here rather than opening a view that will find nothing and blame the board.
  for (const bad of ['#agent/', '#agent/Agent-Three', '#agent/-leading', '#agent/has space'])
    expect(parseRoute(bad), bad).toBeNull()
  expect(parseRoute(routeHref({ kind: 'agent', target: 'mcp-smoke-member' })))
    .toEqual({ kind: 'agent', target: 'mcp-smoke-member' })
  console.log('Verified: #agent/<id> parses and round-trips, #agents is the list, and a malformed id is refused.')
})

/// The address bar is written from app state and read back into app state. If the two disagree anywhere
/// the app rewrites the reader's URL into something else the moment they arrive -- and a link that
/// changes under the person following it is worse than one that does not work.
test('every route survives the round trip through a URL', () => {
  for (const route of [{ kind: 'task', target: '26' }, { kind: 'message', target: '109' },
    { kind: 'channel', target: 'general' }, { kind: 'page', target: 'bal/decisions/acknowledgement' },
    { kind: 'agent', target: 'agent-three' },
    { kind: 'tasks' }, { kind: 'wiki' }, { kind: 'insights' }, { kind: 'questions' }, { kind: 'agents' },
    { kind: 'search' }, { kind: 'releases' }] as const)
    expect(parseRoute(routeHref(route)), routeHref(route)).toEqual(route)
  console.log('Verified: formatting a route and parsing it back returns the same route, for every kind.')
})

/// The board's default scope is one project and most of its rows are in another, so a link with no
/// scope opens, for the recipient, the server's "outside the selected project" refusal -- on the one
/// machine the sender never tested. Absent and "all projects" are different answers and must stay so.
test('a link carries the project it was shared from, and says nothing when it has none', () => {
  expect(parseProject('#task/26?in=demo-project')).toBe('demo-project')
  expect(parseProject('#task/26?in='), 'an empty scope is all projects, not an absent one').toBe('')
  expect(parseProject('#task/26'), 'nothing said means leave the reader where they are').toBeUndefined()
  expect(routeHref({ kind: 'task', target: '26' }, 'demo-project')).toBe('#task/26?in=demo-project')
  expect(routeHref({ kind: 'task', target: '26' }, '')).toBe('#task/26?in=')
  expect(routeHref({ kind: 'task', target: '26' })).toBe('#task/26')
  console.log('Verified: the project scope round-trips, and absent stays distinguishable from empty.')
})

/// The search view is the one screen here that does not name a row: what it shows is a question. A `?q=`
/// makes it shareable -- "I looked, here is what I looked for" -- and it is what lets Back out of a
/// followed hit return to the results instead of to an empty box. It is a parameter rather than a target
/// because free text is not something the board issued, and `toRoute` checks targets against shapes the
/// server enforces.
test('a search fragment carries the question it asked, and only a search carries one', () => {
  expect(parseRoute('#search')).toEqual({ kind: 'search' })
  expect(parseRoute('#search?q=lease+expiry'), 'the query is not part of what the fragment names')
    .toEqual({ kind: 'search' })
  expect(parseTerm('#search?q=lease+expiry')).toBe('lease expiry')
  expect(parseTerm('#search?in=agentboard'), 'a search with no query is a search box').toBe('')
  expect(parseTerm('#task/26')).toBe('')
  expect(routeHref({ kind: 'search' }, 'agentboard', 'lease expiry')).toBe('#search?q=lease+expiry&in=agentboard')
  expect(routeHref({ kind: 'task', target: '26' }, ''), 'and no other route grows a query').toBe('#task/26?in=')
  // The characters a searcher on THIS board reaches for first are the sigils and the punctuation that
  // parses to nothing, which is exactly the query most worth being able to send to somebody else.
  expect(parseTerm(routeHref({ kind: 'search' }, undefined, '#42 & c++'))).toBe('#42 & c++')
  console.log('Verified: #search round-trips its query, and the query stays off every other route.')
})

/// decodeURIComponent throws on a broken escape rather than returning anything, and a hand-edited or
/// chat-mangled URL is exactly where one turns up. Throwing here would blank the whole app on arrival.
test('a fragment with a broken escape is read literally, never thrown', () => {
  expect(() => parseRoute('#channel/%E0%A4%A')).not.toThrow()
  expect(parseRoute('#channel/%E0%A4%A')).toEqual({ kind: 'channel', target: '%E0%A4%A' })
  expect(() => unopenable('#%zz/1')).not.toThrow()
  console.log('Verified: an undecodable fragment degrades to its own characters instead of crashing.')
})

/// A clicked reference and a pasted URL go through the same rules, so a reference can never send the
/// reader somewhere the address bar cannot then name -- or the app would rewrite the URL under them.
test('a reference is held to exactly the rules a fragment is', () => {
  expect(toRoute('task', '26')).toEqual({ kind: 'task', target: '26' })
  expect(toRoute('agent', 'agent-three')).toEqual({ kind: 'agent', target: 'agent-three' })
  expect(toRoute('team', 'demo-project')).toEqual({kind:'team',target:'demo-project'})
  expect(toRoute('task', 'abc')).toBeNull()
  console.log('Verified: toRoute and parseRoute accept and refuse the same things.')
})


test('issue links preserve their own identity and project scope', () => {
  const route = {kind:'issue',target:'42'} as const
  expect(parseRoute(routeHref(route,'demo'))).toEqual(route)
  expect(parseProject(routeHref(route,'demo'))).toBe('demo')
  expect(parseRoute('#issues')).toEqual({kind:'issues'})
  for (const bad of ['#issue/0','#issue/-2','#issue/nope','#issues/42']) expect(parseRoute(bad)).toBeNull()
  console.log('Verified: issue and task IDs cannot collide through routing; invalid issue links are refused.')
})

test('board settings have a shareable view route without an item identifier',()=>{
 expect(parseRoute(routeHref({kind:'settings'},'demo'))).toEqual({kind:'settings'})
 expect(parseRoute('#settings/1')).toBeNull()
 console.log('Verified: board settings route round-trips without inventing an item identity.')
})

test.each(['people','uploads'])('the %s administration page is shareable without implying project access isolation',kind=>{
 const route=parseRoute('#'+kind+'?in=demo-project')
 expect(route).toEqual({kind})
 expect(routeHref(route!,'demo-project')).toBe('#'+kind+'?in=demo-project')
 expect(unopenable('#'+kind)).toBe('')
 console.log('Verified: '+kind+' routes round-trip the navigation context.')
})

test('project settings sections round-trip and reject unknown submenus',()=>{
 for(const section of ['general','teams','responsibilities']){
 const route={kind:'project-settings' as const,target:section}
 expect(parseRoute(routeHref(route,'demo-project'))).toEqual(route)
 }
 expect(parseRoute('#project-settings?in=demo-project')).toEqual({kind:'project-settings',target:'general'})
 expect(parseRoute('#project-settings/teams/members')).toBeNull()
 expect(parseRoute('#project-settings/unknown')).toBeNull()
 console.log('Verified: project settings has exactly three addressable flat sections and a stable default.')
})


test('agent section links round-trip without changing bare identity links',()=>{
 for(const section of ['overview','work','access','instructions'] as const){
  const route={kind:'agent' as const,target:'agent-two',section}
  expect(parseRoute(routeHref(route,'demo-project'))).toEqual(route)
  expect(parseProject(routeHref(route,'demo-project'))).toBe('demo-project')
 }
 expect(parseRoute('#agent/agent-two')).toEqual({kind:'agent',target:'agent-two'})
 for(const suffix of ['unknown','','access/more','access&section=work'])expect(parseRoute('#agent/agent-two?section='+suffix)).toBeNull()
 expect(parseRoute('#agent/not_valid?section=access')).toBeNull()
 expect(unopenable('#agent/agent-two?section=unknown')).toContain('unknown or ambiguous section')
 console.log('Verified: four flat agent sections share valid identity/scope links, while unknown, nested and ambiguous section links are rejected.')
})


test('HR sections and runtime administration have flat shareable routes',()=>{
 for(const section of ['teams','plans','recruitment']){
  const route={kind:'hr' as const,target:section}
  expect(parseRoute(routeHref(route,'demo'))).toEqual(route)
 }
 expect(parseRoute('#runtime?in=demo')).toEqual({kind:'runtime'})
 expect(parseRoute('#provisioning')).toEqual({kind:'provisioning'})
 for(const value of ['#hr/plans/members','#hr/unknown','#runtime/unknown'])expect(parseRoute(value)).toBeNull()
 console.log('Verified: HR sections and runtime administration are flat destinations, with the original Teams/HR entry retained.')
})

test('runtime approvals, allowances and reports have distinct scoped addresses',()=>{
 for(const target of ['allowances','reports']){
  const route={kind:'runtime' as const,target}
  expect(parseRoute(routeHref(route,'demo'))).toEqual(route)
 }
 expect(parseRoute('#runtime')).toEqual({kind:'runtime'})
 expect(parseRoute('#runtime/reports/history')).toBeNull()
 console.log('Verified: runtime sections are independently addressable without introducing nested navigation or changing legacy runtime links.')
})


test('related work routes preserve context and reject ambiguous or incompatible filters',()=>{
 for(const [kind,source] of [['tasks','issue'],['tasks','milestone'],['issues','task'],['issues','milestone']] as const){
  const route={kind,linked:{kind:source,id:26}}
  expect(parseRoute(routeHref(route,'demo'))).toEqual(route)
  expect(parseProject(routeHref(route,'demo'))).toBe('demo')
 }
 for(const hash of ['#tasks?linked=task/26','#issues?linked=issue/7','#tasks?linked=issue/0','#tasks?linked=issue/7&linked=milestone/2','#task/26?linked=issue/7','#tasks?linked=issue/no'])expect(parseRoute(hash)).toBeNull()
 console.log('Verified: linked-work context survives scoped URLs; malformed, duplicate and incompatible contexts are refused.')
})
