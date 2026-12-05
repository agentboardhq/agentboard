// The address bar, written in the board's own reference vocabulary.
//
// `references.tsx` already renders every reachable reference as `#<kind>/<target>` -- #task/26,
// #message/109, #channel/general, #page/onboarding/working-together -- and then preventDefault()s it,
// so that fragment looked true and was decorative. This module is what makes it load-bearing, and it
// adds no second spelling to do so: the URL a person pastes into a chat and the href a rendered message
// carries are the same string, so they cannot come to different conclusions about where #task/26 goes.
// A vocabulary invented here would have been the more obvious thing to write and would have guaranteed
// exactly that disagreement, with one of the two silently wrong.
//
// A FRAGMENT RATHER THAN A PATH. `/task/26` needs the server to answer index.html for a path it has
// never heard of -- an SPA fallback configured per deployment, and a hard 404 on any environment where
// somebody forgot -- and no reader reads it differently from `#task/26`. The chips settled the
// convention before this file existed; this only stops throwing it away.
//
// The singular kinds name a thing and carry a target; the plural and bare ones name a view that is not
// a thing and carry none. `#task/26` and `#tasks` differ by one letter deliberately: one is a row, the
// other is the list that row lives on.

/** The kinds this client can open. Exactly the set `references.tsx` is willing to render as a link. */
export type Thing = 'issue' | 'milestone' | 'task' | 'message' | 'channel' | 'page' | 'agent' | 'worker' | 'project-settings' | 'hr' | 'team' | 'runtime'
/** The views that are not a thing, and so have nothing to point at. */
export type Place = 'issues' | 'milestones' | 'tasks' | 'wiki' | 'insights' | 'questions' | 'assistants' | 'agents' | 'search' | 'releases' | 'connections' | 'provisioning' | 'settings' | 'people' | 'uploads' | 'runtime'
export const AGENT_SECTIONS = ['overview', 'work', 'access', 'instructions'] as const
export type AgentSection = typeof AGENT_SECTIONS[number]
export type Route = ({ kind: 'agent'; target: string; section?: AgentSection } | { kind: Exclude<Thing, 'agent'>; target: string } | { kind: Place; target?: undefined }) & { linked?: {kind: 'task'|'issue'|'milestone'; id:number} }

const THINGS: readonly string[] = ['issue', 'milestone', 'task', 'message', 'channel', 'page', 'agent', 'worker', 'project-settings', 'hr', 'team', 'runtime']
/** `releases` is a Place and not a Thing even though every note it lists is a wiki page with a path.
 *  `#page/releases/0-5-0` already opens one note in the wiki and always will; this names the view that
 *  puts the running version's notes first, which is a way of reading those pages rather than a second
 *  address for any one of them. Giving it a target would have created exactly that second address,
 *  and two URLs for one document is how a link and a bookmark come to disagree. */
const PLACES: readonly string[] = ['issues', 'milestones', 'tasks', 'wiki', 'insights', 'questions', 'assistants', 'agents', 'search', 'releases', 'connections', 'provisioning', 'settings', 'people', 'uploads', 'runtime']
/** What the board hands out: positive, and short enough that Number() is still exact. */
const ID = /^[1-9][0-9]{0,14}$/
/** The agent id shape the server enforces, copied so `#agent/<anything>` cannot become a route the
 *  board could never have issued -- the same reason a task target is checked against {@link ID}. */
const AGENT = /^[a-z0-9][a-z0-9-]{0,79}$/
/** The project a link was shared from, so a reader is not sent to a row their scope hides. */
const SCOPE = 'in'
/**
 * What `#search` was searching for.
 *
 * <p>A QUERY PARAMETER RATHER THAN A TARGET, and the distinction is the same one `#task/26` and `#tasks`
 * already make. A target names something the board issued and {@link toRoute} checks it against the shape
 * the server enforces; free text is not that, and putting it in the target slot would make `search` look
 * like a `Thing` a `BoardReference` could point at, which no reference ever will. `?in=` established that
 * the fragment's query string carries how a view is to be read rather than what it names, and this is the
 * second thing of that kind.</p>
 *
 * <p>Worth adding at all because the search view is otherwise the one screen in this app a reader cannot
 * be sent to: every other one is reconstructible from a fragment, and a search is exactly the thing an
 * agent wants to paste into a channel -- "I looked, here is what I looked for". It also makes Back work
 * after a hit is followed, which is the ordinary way out of a result list and would otherwise return the
 * reader to an empty search box. The kind filter is deliberately NOT in the grammar: it is a way of
 * reading one result set rather than a different search, and a second parameter would be a second thing
 * to keep in step with the view for a link one click from the one that is already shareable.</p>
 */
const TERM = 'q'

/** A hand-edited fragment can carry a broken escape, and decodeURIComponent throws on one rather than
 *  returning anything. The characters as typed are what lets {@link unopenable} quote them back. */
const decode = (text: string) => { try { return decodeURIComponent(text) } catch { return text } }
/** Percent-encodes a target, except the slashes a wiki path is built out of. */
const encode = (target: string) => target.split('/').map(encodeURIComponent).join('/')

function parts(hash: string) {
  const fragment = hash.replace(/^#/, '')
  const query = fragment.indexOf('?')
  return { path: query < 0 ? fragment : fragment.slice(0, query), search: query < 0 ? '' : fragment.slice(query + 1) }
}

/**
 * The same rules a fragment goes through, applied to a kind and target that came from somewhere else --
 * a `BoardReference` the server resolved, in practice.
 *
 * <p>Routing a click through here rather than trusting the reference means a link and the URL it would
 * produce are validated by one function, so `#task/` can never be a URL the app itself is willing to
 * act on and refuses to parse back.</p>
 */
export function toRoute(kind: string, target: string): Route | null {
  if(kind==='runtime')return !target?{kind:'runtime'}:['allowances','reports'].includes(target)?{kind:'runtime',target}:null
  if(kind==='team')return /^[a-z0-9][a-z0-9-]{0,63}$/.test(target)?{kind:'team',target}:null
  if(kind==='hr')return ['teams','plans','recruitment'].includes(target)?{kind:'hr',target}:null
  if(kind==='project-settings')return !target||['general','teams','responsibilities'].includes(target)?{kind:'project-settings',target:target||'general'}:null
  if (!target) return PLACES.includes(kind) ? { kind: kind as Place } : null
  if (!THINGS.includes(kind)) return null
  if ((kind === 'issue' || kind === 'milestone' || kind === 'task' || kind === 'message') && !ID.test(target)) return null
  if ((kind === 'agent' || kind === 'worker') && !AGENT.test(target)) return null
  return { kind: kind as Thing, target }
}

/** What a fragment names, or null when it names nothing this client can open. */
export function parseRoute(hash: string): Route | null {
  const { path, search } = parts(hash)
  // The FIRST slash only, because a wiki path is made of them: #page/onboarding/working-together names
  // one page, not a page called `onboarding` with something trailing it.
  const cut = path.indexOf('/')
  const route = toRoute(cut < 0 ? path : path.slice(0, cut), decode(cut < 0 ? '' : path.slice(cut + 1)))
  const params = new URLSearchParams(search)
  // A related-work list is a destination, not a transient table filter: Back and shared links
  // must retain its source. Refuse ambiguous context rather than silently broaden the read.
  if (params.has('linked')) {
    const values=params.getAll('linked'), match=/^(task|issue|milestone)\/([1-9][0-9]{0,14})$/.exec(values[0])
    if(values.length!==1||!match||!route) return null
    const kind=match[1] as 'task'|'issue'|'milestone'
    if(!((route.kind==='tasks'&&(kind==='issue'||kind==='milestone'))||(route.kind==='issues'&&(kind==='task'||kind==='milestone')))) return null
    return {...route,linked:{kind,id:Number(match[2])}}
  }
  if (route?.kind === 'agent' && params.has('section')) {
    const sections = params.getAll('section')
    if (sections.length !== 1 || !AGENT_SECTIONS.includes(sections[0] as AgentSection)) return null
    return { ...route, section: sections[0] as AgentSection }
  }
  return route
}

/**
 * The project a fragment was shared from: a project id, '' for all projects, or undefined when the
 * fragment says nothing and the reader's own choice should stand.
 *
 * <p>This is here because the board's default scope is one project and most of its rows are in
 * another. Without it the sender's `#message/6` opens, for the recipient, the server's "outside the
 * selected project" refusal -- honest, and still a link that did not work for the one person it was
 * sent to. Absent and empty are different answers, hence `has` rather than a falsy check.</p>
 */
export function parseProject(hash: string): string | undefined {
  const params = new URLSearchParams(parts(hash).search)
  return params.has(SCOPE) ? params.get(SCOPE) ?? '' : undefined
}

/**
 * What `#search` was searching for, or '' when the fragment says nothing. Unlike {@link parseProject}
 * there is no third answer: a search with no query is a search box, which is what '' already means.
 */
export function parseTerm(hash: string): string {
  return new URLSearchParams(parts(hash).search).get(TERM) ?? ''
}

/** The fragment for a route, project scope and search term included. '' when there is nothing worth
 *  naming. Built through URLSearchParams rather than string concatenation now that two parameters can
 *  appear: the `&` between them is the kind of detail that is written correctly once and then copied
 *  wrongly into the second caller. */
export function routeHref(route: Route | null, project?: string, term?: string): string {
  if (!route) return ''
  const params = new URLSearchParams()
  if (route.kind === 'agent' && route.section) params.set('section', route.section)
  if (route.linked) params.set('linked',route.linked.kind+'/'+route.linked.id)
  if (term) params.set(TERM, term)
  if (project !== undefined) params.set(SCOPE, project)
  const query = params.toString()
  return '#' + route.kind + (route.target ? '/' + encode(route.target) : '') + (query ? '?' + query : '')
}

const short = (path: string) => path.length > 60 ? path.slice(0, 60) + '…' : path

/**
 * Why a fragment could not be opened, as a sentence for the person who was sent it. '' when there is
 * nothing to say, which is an empty fragment or one that parses.
 *
 * <p>The alternative is silence, and silence is the worst answer available here: a link naming nothing
 * would drop the reader on the default view, which looks exactly like a link that worked and led
 * somewhere unremarkable. They would close the tab believing they had seen what they were sent.</p>
 */
export function unopenable(hash: string): string {
  const { path } = parts(hash)
  if (!path || parseRoute(hash)) return ''
  const kind = path.split('/')[0]
  if (kind === 'agent' && toRoute('agent', decode(path.slice(6))) && new URLSearchParams(parts(hash).search).has('section'))
    return 'That agent settings link has an unknown or ambiguous section. Use Overview, Work, Access or Instructions.'
  return '“#' + short(decode(path)) + '” does not name anything on this board. A shareable link looks'
    + ' like #task/26, #message/109, #channel/general, #agent/agent-three or #page/onboarding.'
}
