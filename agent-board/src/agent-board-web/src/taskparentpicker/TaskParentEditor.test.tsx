import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Api, BoardTask } from '../api'
import { TaskParentEditor } from './TaskParentEditor'

beforeEach(() => {
  HTMLDialogElement.prototype.close=function(){this.open=false}
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
})
afterEach(() => { cleanup(); Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal') })
const task = { id: 1, title: 'Move me', channel: 'project-channel', parentId: 2, version: 7 } as BoardTask

test('parent editor keeps channel scope and sends explicit null only on confirmed detach', async () => {
  const saved = vi.fn()
  const api = vi.fn(async (_path: string, options?: RequestInit) => options ? {} : {
    items: [{ id: 2, title: 'Current parent', state: 'open' }], nextCursor: 2, hasMore: false,
  })
  render(<TaskParentEditor api={api as Api} task={task} onClose={() => {}} onSaved={saved}/>)
  await screen.findByText(/#2 Current parent/)
  expect(api.mock.calls[0][0]).toContain('channel=project-channel')
  expect(api.mock.calls.some(call => call[1])).toBe(false)
  fireEvent.click(screen.getByLabelText('Make top-level'))
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Independent deliverable' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByRole('button', { name: 'Save' })
  expect(api.mock.calls.find(call => call[1])?.[0]).toBe('/tasks/1/parent')
  expect(JSON.parse(String(api.mock.calls.find(call => call[1])?.[1]?.body))).toEqual({ expectedVersion: 7, parentId: null, reason: 'Independent deliverable' })
  expect(saved).toHaveBeenCalledOnce()
  console.log('Verified: candidate reads retain channel scope and detach preserves explicit null in the mutation contract.')
})

test('rejected move rereads current facts without retrying or replacing the draft version', async () => {
  const api = vi.fn(async (path: string, options?: RequestInit) => {
    if (options) throw Error('Version conflict')
    if (path === '/tasks/1') return { ...task, version: 8, parentId: 3 }
    return { items: [], nextCursor: 0, hasMore: false }
  })
  render(<TaskParentEditor api={api as Api} task={task} onClose={() => {}} onSaved={() => {}}/>)
  fireEvent.click(screen.getByLabelText('Make top-level'))
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Separate scope' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('Version conflict')
  expect(screen.getByText('Current parent: #3')).toBeTruthy()
  expect(screen.getByText('Current task version: 8. Draft expected version: 7.')).toBeTruthy()
  expect(api.mock.calls.filter(call => call[1])).toHaveLength(1)
  expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Separate scope')
  console.log('Verified: conflict refresh preserves the original draft and never silently retries a parent move.')
})
