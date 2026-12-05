import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TaskParentPicker } from './TaskParentPicker'
import type { ParentCandidate, TaskParentPickerProps } from './TaskParentPicker'

beforeEach(() => {
  HTMLDialogElement.prototype.close=function(){this.open=false}
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true } })
})
afterEach(() => { cleanup(); Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal') })
const candidate = (id: number, parentId: number | null = null, state = 'open'): ParentCandidate => ({ id, parentId, state, title: `Task ${id}`, depth: 0 })
function props(overrides: Partial<TaskParentPickerProps> = {}): TaskParentPickerProps {
  return { task: { id: 1, title: 'Target', parentId: 9, version: 17 }, candidates: [candidate(9)], loadMore: vi.fn(), onSearch: vi.fn(), onSubmit: vi.fn(), onClose: vi.fn(), ...overrides }
}
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))
const choose = () => fireEvent.click(screen.getByRole('radio', { name: /#9 Task 9/ }))

test('self and known descendants stay excluded across search pages and cycles terminate', () => {
  const p = props({ candidates: [candidate(1, 3), candidate(2, 1), candidate(3, 2), candidate(4, null, 'done'), candidate(5, null, 'cancelled'), candidate(9)] })
  const view = render(<TaskParentPicker {...p}/>)
  expect(screen.getAllByRole('radio')).toHaveLength(2)
  view.rerender(<TaskParentPicker {...p} candidates={[candidate(3, 2), candidate(9)]}/> )
  expect(screen.getAllByRole('radio')).toHaveLength(2)
  console.log('Verified: self, descendants and closed parents are excluded; cyclic edges terminate and search retains known ancestry.')
})

test('top-level sends the exact original version and reason only on explicit save', async () => {
  const p = props(), view = render(<TaskParentPicker {...p}/>)
  fireEvent.click(screen.getByRole('radio', { name: 'Make top-level' }))
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: '  Independent work  ' } })
  view.rerender(<TaskParentPicker {...p} task={{ ...p.task, version: 18 }}/>)
  expect(p.onSubmit).not.toHaveBeenCalled()
  await act(async () => save())
  expect(p.onSubmit).toHaveBeenCalledExactlyOnceWith({ taskId: 1, parentId: null, expectedVersion: 17, reason: '  Independent work  ' })
  expect(p.onClose).not.toHaveBeenCalled()
  console.log('Verified: top-level submits null, the captured version and unmodified reason without optimistic closure.')
})

test('loading, errors and partial pages expose explicit search and pagination without losing selection', () => {
  const p = props({ loading: true, hasMore: true }), view = render(<TaskParentPicker {...p}/>)
  expect(screen.getByRole('status').textContent).toContain('Loading')
  expect((screen.getByRole('button', { name: 'Load more candidates' }) as HTMLButtonElement).disabled).toBe(true)
  choose()
  fireEvent.change(screen.getByLabelText('Search parent tasks'), { target: { value: 'different' } })
  expect(p.onSearch).toHaveBeenCalledWith('different')
  view.rerender(<TaskParentPicker {...p} loading={false} error="Network unavailable" candidates={[]}/> )
  expect(screen.getByRole('alert').textContent).toBe('Network unavailable')
  expect(screen.getByText('Chosen parent: #9 Task 9')).toBeTruthy()
  expect(screen.getByText(/Missing tasks may still be valid parents/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading candidates' }))
  expect(p.loadMore).toHaveBeenCalledTimes(1)
  expect(p.onSubmit).not.toHaveBeenCalled()
  console.log('Verified: loading, partial results, search and retry remain explicit and selection survives missing pages.')
})

test('pending requests block duplicate submits and dismissal while rejected drafts survive reconnect', async () => {
  let reject!: (error: Error) => void
  const onSubmit = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail }))
  const p = props({ onSubmit }), view = render(<TaskParentPicker {...p}/>)
  choose()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Keep this reason' } })
  save()
  fireEvent.submit(screen.getByRole('button', { name: 'Saving…' }).closest('form')!)
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(onSubmit).toHaveBeenCalledTimes(1)
  expect(p.onClose).not.toHaveBeenCalled()
  await act(async () => reject(new Error('409: version conflict')))
  expect(screen.getByRole('alert').textContent).toContain('409')
  expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Keep this reason')
  expect((screen.getByRole('radio', { name: /#9 Task 9/ }) as HTMLInputElement).checked).toBe(true)
  view.rerender(<TaskParentPicker {...p} loading={false} submissionError="Network error"/>)
  expect(onSubmit).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('alert').textContent).toBe('Network error')
  expect(onSubmit.mock.calls[0]).toEqual([{ taskId: 1, parentId: 9, expectedVersion: 17, reason: 'Keep this reason' }])
  console.log('Verified: pending requests prevent duplicate submission and dismissal; conflicts/network errors preserve drafts without resubmitting.')
})

test('target changes clear stale drafts and busy props block Save', () => {
  const p = props(), view = render(<TaskParentPicker {...p}/>)
  choose()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Old draft' } })
  view.rerender(<TaskParentPicker {...p} busy/> )
  expect((screen.getByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true)
  view.rerender(<TaskParentPicker {...p} task={{ ...p.task, id: 20 }}/>)
  expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('')
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(p.onClose).toHaveBeenCalledTimes(1)
  console.log('Verified: changing target resets drafts, controlled busy prevents Save, and idle Escape cancellation closes.')
})

test('newly discovered ineligible selection blocks Save and closing restores focus', () => {
  const opener = document.createElement('button'); document.body.append(opener); opener.focus()
  const p = props(), view = render(<TaskParentPicker {...p}/>)
  choose()
  view.rerender(<TaskParentPicker {...p} candidates={[candidate(9, 1)]}/> )
  expect(screen.getByRole('alert').textContent).toContain('no longer eligible')
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  view.unmount()
  expect(document.activeElement).toBe(opener)
  opener.remove()
  console.log('Verified: newly learned descendant links invalidate Save and unmount restores opener focus.')
})

test('conflicted drafts adopt a newer version only after explicit review and Save', async () => {
  const onSubmit = vi.fn().mockRejectedValueOnce(new Error('409: version conflict')).mockResolvedValue(undefined)
  const p = props({ onSubmit }), view = render(<TaskParentPicker {...p}/>)
  choose()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Retain this draft' } })
  await act(async () => save())
  view.rerender(<TaskParentPicker {...p} task={{ ...p.task, parentId: 8, version: 18 }}/>)
  expect(screen.getByText('Current parent: #8')).toBeTruthy()
  expect(screen.getByText('Current task version: 18. Draft expected version: 17.')).toBeTruthy()
  expect(screen.getByRole('status').textContent).toContain('This task has changed')
  expect(screen.getByRole('alert').textContent).toContain('409')
  expect(onSubmit).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Review latest task version' }))
  expect(onSubmit).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Current task version: 18. Draft expected version: 18.')).toBeTruthy()
  expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Retain this draft')
  expect((screen.getByRole('radio', { name: /#9 Task 9/ }) as HTMLInputElement).checked).toBe(true)
  await act(async () => save())
  expect(onSubmit).toHaveBeenLastCalledWith({ taskId: 1, parentId: 9, expectedVersion: 18, reason: 'Retain this draft' })
  console.log('Verified: conflict retains draft; newer versions do not silently rebase or retry; explicit review then Save uses the new version.')
})

test('review preserves but revalidates a chosen parent against fresh candidate eligibility', () => {
  const p = props(), view = render(<TaskParentPicker {...p}/>)
  choose()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Move work' } })
  view.rerender(<TaskParentPicker {...p} task={{ ...p.task, version: 18 }} candidates={[candidate(9, null, 'done')]}/> )
  fireEvent.click(screen.getByRole('button', { name: 'Review latest task version' }))
  expect(screen.getByText('Chosen parent: #9 Task 9')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('no longer eligible')
  fireEvent.submit(screen.getByRole('button', { name: 'Save' }).closest('form')!)
  expect(p.onSubmit).not.toHaveBeenCalled()
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  console.log('Verified: version review retains the chosen parent but cannot bypass current eligibility checks.')
})

test('pending submission and controlled busy prevent version review and duplicate requests', async () => {
  let resolve!: () => void
  const onSubmit = vi.fn(() => new Promise<void>(done => { resolve = done }))
  const p = props({ onSubmit }), view = render(<TaskParentPicker {...p}/>)
  choose()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Move work' } })
  save()
  const updated = { ...p, task: { ...p.task, version: 18 } }
  view.rerender(<TaskParentPicker {...updated}/>)
  const review = screen.getByRole('button', { name: 'Review latest task version' }) as HTMLButtonElement
  expect(review.disabled).toBe(true)
  fireEvent.click(review)
  fireEvent.submit(review.closest('form')!)
  expect(onSubmit).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Current task version: 18. Draft expected version: 17.')).toBeTruthy()
  await act(async () => resolve())
  view.rerender(<TaskParentPicker {...updated} busy/>)
  expect(review.disabled).toBe(true)
  expect(onSubmit).toHaveBeenCalledTimes(1)
  console.log('Verified: pending and controlled busy states prevent version review and duplicate submission.')
})

test('Save and direct form submission require a nonblank reason', () => {
  const p = props()
  render(<TaskParentPicker {...p}/>)
  choose()
  const button = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: ' \n\t ' } })
  expect(button.disabled).toBe(true)
  fireEvent.submit(button.closest('form')!)
  expect(p.onSubmit).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Auditable reason' } })
  expect(button.disabled).toBe(false)
  console.log('Verified: empty and whitespace-only reasons block both Save and direct form submission.')
})

test('hidden parent dialog releases the modal layer and restores its draft when visible again',()=>{
 const p=props(),view=render(<TaskParentPicker {...p}/>)
 choose()
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Retain this review'}})
 view.rerender(<TaskParentPicker {...p} active={false}/>)
 expect(screen.queryByRole('dialog')).toBeNull()
 view.rerender(<TaskParentPicker {...p} active/>)
 expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Retain this review')
 expect((screen.getByRole('radio',{name:/#9 Task 9/}) as HTMLInputElement).checked).toBe(true)
 expect(p.onSubmit).not.toHaveBeenCalled()
 console.log('Verified: hiding the parent picker preserves selection and reason without leaving its modal open.')
})
