import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Api, BoardTask } from './api'
import { TaskPlanningAudit, TaskPlanningEditor } from './TaskPlanning'

beforeEach(() => {
  HTMLDialogElement.prototype.close=function(){this.open=false}
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
})
afterEach(() => { cleanup(); Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal') })

test('planning history distinguishes unknown effort from an explicit zero without showing raw JSON', () => {
  const view = render(<TaskPlanningAudit note={JSON.stringify({ previous: { estimatedWorkHours: null, plannedStartAt: null, dueAt: null }, current: { estimatedWorkHours: 0, plannedStartAt: null, dueAt: null } })}/>)
  expect(view.container.textContent).toContain('Estimated effort: unset \u2192 0 work hours.')
  expect(view.container.textContent).toContain('Deadline: unset \u2192 unset.')
  expect(view.container.textContent).not.toContain('estimatedWorkHours')
  console.log('Verified: planning audit remains readable and distinguishes missing estimates from zero effort.')
})
const task = { id: 935, version: 7, estimatedWorkHours: 1.25, plannedStartAt: '2026-11-01T01:30:00.123456Z', dueAt: '2026-11-03T14:25:00.654321Z' } as BoardTask

test('effort edits preserve exact untouched instants and submit the version the editor opened', async () => {
  const api = vi.fn().mockResolvedValue({}), saved = vi.fn()
  const props = { task, api: api as Api, identity: 'owner', active: true, onSaved: saved, onClose: vi.fn() }
  const view = render(<TaskPlanningEditor {...props}/>)
  fireEvent.change(screen.getByLabelText('Estimated work hours'), { target: { value: '2.75' } })
  view.rerender(<TaskPlanningEditor {...props} task={{ ...task, version: 8, dueAt: null }}/>)
  fireEvent.click(screen.getByText('Save planning'))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const body = JSON.parse(api.mock.calls[0][1].body)
  expect(body).toEqual({ agent: 'owner', expectedVersion: 7, estimatedWorkHours: 2.75, plannedStartAt: task.plannedStartAt, dueAt: task.dueAt })
  console.log('Verified: effort edits retain full-precision dates and never silently adopt a concurrent version.')
})

test('explicit blank fields clear planning and a conflict preserves the unsaved draft', async () => {
  const api = vi.fn().mockRejectedValue(new Error('The task version changed')), saved = vi.fn()
  render(<TaskPlanningEditor task={task} api={api as Api} identity="owner" active onSaved={saved} onClose={vi.fn()}/>)
  for (const label of ['Estimated work hours', 'Planned start', 'Deadline']) fireEvent.change(screen.getByLabelText(label), { target: { value: '' } })
  fireEvent.click(screen.getByText('Save planning'))
  await screen.findByRole('alert')
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ agent: 'owner', expectedVersion: 7, estimatedWorkHours: null, plannedStartAt: null, dueAt: null })
  expect(saved).not.toHaveBeenCalled()
  expect((screen.getByLabelText('Planned start') as HTMLInputElement).value).toBe('')
  expect((screen.getByText('Save planning') as HTMLButtonElement).disabled).toBe(false)
  console.log('Verified: clearing uses explicit null and a rejected write preserves the draft without automatic retry.')
})
