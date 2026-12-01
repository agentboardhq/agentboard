import type { BoardReference, BoardTask, Message, WikiPage } from './api'
import { routeHref, toRoute } from './route'

export type MarkdownFile = { filename: string; text: string }
const label = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>]/g, '\\$&')
const filename = (value: string) => value.normalize('NFKC').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 100).replace(/-+$/g, '') || 'board-item'

/** Build links from the app location, never its login query, fragment, or userinfo. A copied
 * signed URL would turn a harmless snapshot into a credential distribution mechanism. */
function source(kind: string, target: string, location: string): string {
  const url = new URL(location)
  url.username = ''; url.password = ''; url.search = ''
  url.hash = routeHref(toRoute(kind, target), '')
  return url.href
}

/** Leave the original Markdown untouched. An appendix avoids corrupting code fences, existing
 * Markdown links and examples, and makes unresolved references honest even outside this app. */
function references(refs: readonly BoardReference[] | null | undefined, location: string, itemUrl: string): string {
  if (!refs?.length) return ''
  const unique = [...new Map(refs.map(r => [r.token, r])).values()]
  const rows = unique.map(r => {
    const name = label(r.token + (r.label ? ' — ' + r.label : ''))
    if (!r.exists) return '- ' + name + ' (unavailable reference)'
    if (r.kind === 'file') return '- [' + name + '](' + itemUrl + ') (attachment: open the source item on the board; bytes are not included)'
    if (!toRoute(r.kind, r.target)) return '- ' + name + ' (board reference; no direct view)'
    return '- [' + name + '](' + source(r.kind, r.target, location) + ')'
  })
  return '\n\n---\n\n## Board references\n\nLinks require access to the source board.\n\n' + rows.join('\n') + '\n'
}

function documentFile(name: string, title: string, metadata: string[], body: string, refs: readonly BoardReference[] | null | undefined, location: string, itemUrl: string): MarkdownFile {
  return { filename: filename(name) + '.md', text: '# ' + label(title) + '\n\n' + metadata.join('\n') + '\n- Source: ' + itemUrl + '\n\nSnapshot of the saved item. Linked content and attachments are not included.\n\n---\n\n' + body + references(refs, location, itemUrl) }
}

export function wikiMarkdown(page: WikiPage, location: string): MarkdownFile {
  return documentFile('wiki-' + page.path + '-v' + page.version, page.title,
    ['- Wiki path: ' + label(page.path), '- Revision: ' + page.version, '- Updated: ' + label(page.updatedAt), '- Updated by: ' + label(page.updatedBy)],
    page.markdown, page.references, location, source('page', page.path, location))
}

export function taskMarkdown(task: BoardTask, location: string): MarkdownFile {
  const body = task.body + (task.note ? '\n\n## Task note\n\n' + task.note : '')
  return documentFile('task-' + task.id + '-' + task.title, 'Task #' + task.id + ': ' + task.title,
    ['- Task: #' + task.id, '- Revision: ' + task.version, '- State at export: ' + task.state, '- Channel: ' + label(task.channel), '- Created by: ' + label(task.createdBy), '- Updated: ' + label(task.updatedAt)],
    body, task.references, location, source('task', String(task.id), location))
}

export function messageMarkdown(message: Message, location: string): MarkdownFile {
  let body = message.format === 'bal' && message.rendered
    ? '## Rendered message\n\n' + message.rendered + '\n\n## Original BAL\n\n' + message.body : message.body
  if (message.question) {
    const q = message.question
    body += '\n\n## Decision choices\n\n- Decision-maker: ' + label(q.decisionMaker) + '\n- Round: ' + (message.questionRevision ?? 1)
      + (q.taskId ? '\n- Related task: #' + q.taskId : '') + '\n\n'
      + q.options.map((o, i) => (i + 1) + '. **' + label(o.label) + '** (`' + o.id + '`)' + (q.recommendedOptionId === o.id ? ' — Recommended' : '') + '\n\n' + o.description).join('\n\n')
      + (q.recommendationReason ? '\n\nRecommendation reason: ' + q.recommendationReason : '')
      + '\n\nOther / custom answer is available. Recommendations are not approvals. Answer history is available on the source board and is not included in this message snapshot.'
  }
  return documentFile('message-' + message.id + '-' + message.sender, 'Message ^' + message.id,
    ['- Message: ^' + message.id, '- Sender: ' + label(message.sender), '- Channel: ' + label(message.channel), '- Kind: ' + label(message.kind), '- Created: ' + label(message.createdAt),
      ...(message.recipient ? ['- Recipient: ' + label(message.recipient)] : []), ...(message.replyTo ? ['- Reply to: ' + source('message', String(message.replyTo), location)] : [])],
    body, message.references, location, source('message', String(message.id), location))
}

export function downloadMarkdown(file: MarkdownFile): void {
  const url = URL.createObjectURL(new Blob([file.text], { type: 'text/markdown;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url; anchor.download = file.filename
  document.body.appendChild(anchor)
  try { anchor.click() } finally {
    anchor.remove()
    // Revoking synchronously can invalidate the URL before the browser consumes the click.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
