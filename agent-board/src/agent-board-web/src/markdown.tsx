/**
 * How this board renders a wiki page's Markdown. One implementation, for every view that shows one.
 *
 * It was the wiki's private business until the Releases view needed the same thing, and a second copy
 * would have been the expensive kind of duplicate: the `[[path]]` rewrite, the fence rules that keep an
 * example path literal, the set of elements board references are linked inside, and the rule that an
 * external link opens in a new tab are all decisions somebody made once with a reason. A second copy
 * starts identical and diverges on the first fix applied to whichever file the next author opened --
 * and the reader sees two pages from the same wiki behaving differently, with nothing on screen saying
 * which one is right.
 *
 * What did NOT move here is where a link goes. Each view answers that for itself through {@link Wiki
 * Link}, because it is the one genuine difference: the wiki has the page list in hand and can say a
 * path names nothing, and a view that does not have it must not pretend to know either way.
 */
import { createElement, createContext, useContext } from 'react'
import { MarkdownImage } from './ExternalImages'
import type { ReactNode } from 'react'
import { ExternalLink, TriangleAlert } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { BoardReference } from './api'
import { linkifyChildren } from './references'
import type { Navigate } from './references'

/** A link belongs to the wiki unless it names a scheme, a protocol-relative host, or an in-page anchor. */
const internal = (href: string) => !!href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//') && !href.startsWith('#')
/** `[text](/project/x)`, `[text](./project/x)` and a trailing slash or fragment all name the same page. */
const wikiPath = (href: string) => href.split(/[?#]/)[0].replace(/^\.?\//, '').replace(/\/+$/, '')
/**
 * `[[project/agentboard/roadmap]]` and `[[project/agentboard/roadmap|the roadmap]]`, rewritten to
 * ordinary Markdown links before parsing. The two code alternatives match first and are returned
 * untouched, so a path shown as an example inside a fence or a code span stays literal.
 */
const wikiLinks = (markdown: string) => markdown.replace(/```[\s\S]*?```|`[^`\n]*`|\[\[([^[\]|\n]+)(?:\|([^[\]\n]+))?\]\]/g,
  (whole, path: string | undefined, label: string | undefined) => path ? '[' + (label || path).trim() + '](' + path.trim() + ')' : whole)

/**
 * The elements that hold prose. Board references are linked inside these and nowhere else, which is
 * what lets this file stay ignorant of Markdown: by the time children reach a component, a code span
 * or a fenced block is an element rather than a string, so `linkifyChildren` steps over it without a
 * second copy of the scanner's fence rules living here. `a` and `code` are absent on purpose -- link
 * text and quoted code are not places a reference was written.
 */
const TEXTUAL = ['p', 'li', 'td', 'th', 'em', 'strong', 'del', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const

/**
 * What a view does with a wiki path written inside a page.
 *
 * `known` has three answers on purpose. True and false are the wiki's, which holds the page list; a
 * view that does not hold it leaves this undefined and gets a plain link with no claim attached. The
 * two-state version of this field would have forced such a view to either flag every link as missing
 * or assert that every one resolves, and both are statements it has no evidence for.
 */
export type WikiLink = { href: string; open: () => void; known?: boolean }

/**
 * A wiki page's Markdown, rendered.
 *
 * `references` is what the SERVER resolved from this exact text. Passing the saved page's references
 * alongside unsaved text would put links at positions nothing approved, which is why the wiki's editor
 * preview passes null rather than the page's own set.
 */
type RenderContextValue = { references?: readonly BoardReference[] | null; link: (path: string) => WikiLink; onNavigate?: Navigate; scope: string }
const Rendering = createContext<RenderContextValue>({ link: () => ({ href: '', open: () => {} }), scope: '' })
const components: Components = {
  img: function ImageRenderer({ src, alt, title }) {
    const scope = useContext(Rendering).scope
    return <MarkdownImage key={scope} src={typeof src === 'string' ? src : undefined} alt={alt} title={title} scope={scope}/>
  },
  a: function LinkRenderer({ href, children }) {
    const { link } = useContext(Rendering)
    if (href?.startsWith('#')) return <a href={href}>{children}</a>
    if (!href || !internal(href)) return <a href={href} target="_blank" rel="noreferrer">{children}<ExternalLink size={12}/></a>
    const path = wikiPath(href), target = link(path)
    return <a className={'wiki-link '+(target.known === false ? 'unknown' : '')} href={target.href}
      title={target.known === false ? 'No page at '+path+' yet' : path}
      onClick={e=>{e.preventDefault();target.open()}}>{children}{target.known === false && <TriangleAlert size={12}/>}</a>
  },
  ...Object.fromEntries(TEXTUAL.map(tag => [tag, function TextRenderer({ children, node: _node, ...rest }: { node?: unknown; children?: ReactNode }) {
    const { references, onNavigate } = useContext(Rendering)
    return createElement(tag, rest, linkifyChildren(children, references, onNavigate))
  }])) as Components,
}
// Stable renderer component identities preserve an explicitly loaded image during live refreshes.
// Scope includes the document key and exact content; consent cannot follow an image to a different item.
export function Markdown({ text, references, link, onNavigate, imageScope = '' }: {
  text: string; references?: BoardReference[] | null; link: (path: string) => WikiLink; onNavigate?: Navigate; imageScope?: string
}) {
  return <Rendering.Provider value={{ references, link, onNavigate, scope: imageScope + '\n' + text }}><div className="markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{wikiLinks(text)}</ReactMarkdown>
  </div></Rendering.Provider>
}
