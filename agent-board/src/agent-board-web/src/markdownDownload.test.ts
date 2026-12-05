import { afterEach, expect, test, vi } from 'vitest'
import { downloadMarkdown, messageMarkdown, taskMarkdown, wikiMarkdown } from './markdownDownload'
import type { BoardTask, Message, WikiPage } from './api'

const location = 'https://user:password@board.example/app/?token=secret#message/9?key=hidden'
const wiki: WikiPage = { path: 'manual/intro', title: 'Überblick', version: 4, updatedBy: 'writer', updatedAt: '2026-10-01T10:00:00Z', movedTo: null, deletedAt: null, deletedBy: null, action: 'save', markdown: '# Original\n\n```sh\necho "#42"\n```\n\n**Grüße**\n' }
const message: Message = { id: 9, sender: 'writer', channel: 'engineering', recipient: null, body: '**Result**\n\nDone.', kind: 'update', replyTo: 8, clientMessageId: 'uuid', createdAt: wiki.updatedAt, resolvedAt: null, resolvedBy: null }
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

test('saved Markdown and Unicode survive while generated source links exclude authentication and view state', () => {
  const result = wikiMarkdown(wiki, location)
  expect(result.text).toContain(wiki.markdown)
  expect(result.text).toContain('Revision: 4')
  expect(result.filename).toBe('wiki-manual-intro-v4.md')
  expect(result.text).toContain('https://board.example/app/#page/manual/intro?in=')
  for (const secret of ['user:', 'password', 'token=', 'secret', 'key=', 'hidden']) expect(result.text).not.toContain(secret)
  console.log('Verified: saved Markdown and Unicode survive; generated links omit login/query/fragment secrets.')
})

test('references stay readable without rewriting fenced examples or exporting attachment credentials', () => {
  const references = [
    { kind: 'task', target: '42', token: '#42', label: 'Useful task', exists: true },
    { kind: 'message', target: '20', token: '^20', label: null, exists: false },
    { kind: 'file', target: 'file-abc', token: '!file-abc', label: 'Diagram', exists: true },
    { kind: 'team', target: 'engineering', token: '&engineering', label: 'Engineering', exists: true },
  ]
  const result = wikiMarkdown({ ...wiki, references: [...references, references[0]] }, location)
  expect(result.text).toContain(wiki.markdown)
  expect(result.text.match(/#task\/42/g)).toHaveLength(1)
  expect(result.text).toContain('unavailable reference')
  expect(result.text).toContain('attachment: open the source item')
  expect(result.text).toContain('https://board.example/app/#team/engineering?in=')
  expect(result.text).not.toContain('no direct view')
  expect(result.text).not.toContain('/bytes')
  console.log('Verified: duplicate references collapse, missing references stay explicit and attachment bytes are not exported.')
})

test('task snapshot records revision state and closing note with a safe filename', () => {
  const task = { id: 42, title: '../Windows: fix?', body: '*Brief*', version: 3, state: 'done', channel: 'engineering', createdBy: 'writer', updatedAt: wiki.updatedAt, note: '**Verified**', references: [] } as unknown as BoardTask
  const result = taskMarkdown(task, location)
  expect(result.text).toContain('Revision: 3')
  expect(result.text).toContain('State at export: done')
  expect(result.text).toContain('*Brief*\n\n## Task note\n\n**Verified**')
  expect(result.filename).toMatch(/^task-42-[a-zA-Z0-9_-]+\.md$/)
  console.log('Verified: task revision, state and closing note are exported with a filesystem-safe filename.')
})

test('BAL exports retain original notation alongside server-rendered prose and reply context', () => {
  const result = messageMarkdown({ ...message, format: 'bal', body: 'DONE #42 SHIPPED', rendered: 'Task 42 is shipped.' }, location)
  expect(result.text).toContain('Task 42 is shipped.')
  expect(result.text).toContain('DONE #42 SHIPPED')
  expect(result.text).toContain('https://board.example/app/#message/8?in=')
  expect(result.filename).toBe('message-9-writer.md')
  console.log('Verified: BAL keeps original text, server rendering and credential-free reply context.')
})

test('download uses UTF-8 Markdown and retains its object URL until after click dispatch', () => {
  vi.useFakeTimers()
  const create = vi.fn((_blob: Blob) => 'blob:download'), revoke = vi.fn()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }))
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) {
    expect(this.isConnected).toBe(true)
    expect(this.download).toBe('message-9-writer.md')
    expect(this.href).toBe('blob:download')
  })
  downloadMarkdown(messageMarkdown(message, location))
  expect(click).toHaveBeenCalledOnce()
  expect(create.mock.calls[0][0]).toBeInstanceOf(Blob)
  expect((create.mock.calls[0][0] as Blob).type).toBe('text/markdown;charset=utf-8')
  expect(document.querySelector('a[download]')).toBeNull()
  expect(revoke).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000)
  expect(revoke).toHaveBeenCalledWith('blob:download')
  console.log('Verified: UTF-8 download dispatch retains the URL until the browser can consume it and cleans up afterward.')
})


test('structured question snapshots retain choices without claiming to include answer history', () => {
  const saved = messageMarkdown({ id: 518, sender: 'author', channel: 'general', kind: 'question', body: 'Which path?', createdAt: '2026-10-09T00:00:00Z', questionRevision: 2,
    question: {decisionMaker:'operator', options:[{id:'small',label:'Small scope',description:'Earlier feedback'}], recommendedOptionId:'small', recommendationReason:'Lower risk',taskId:42} } as Message, 'http://board.local/#questions')
  expect(saved.text).toContain('Decision-maker: operator')
  expect(saved.text).toContain('Round: 2')
  expect(saved.text).toContain('Small scope')
  expect(saved.text).toContain('Earlier feedback')
  expect(saved.text).toContain('Recommended')
  expect(saved.text).toContain('Answer history is available on the source board')
  console.log('Verified: exported question snapshots preserve immutable choices and explicitly exclude separately stored answer history.')
})
