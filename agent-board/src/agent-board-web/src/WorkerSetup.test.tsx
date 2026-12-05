import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { WorkerSetup } from './WorkerSetup'

afterEach(cleanup)
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Worker harness' }), { target: { value } })
const project = () => screen.getByRole('textbox', { name: 'Project ID' }) as HTMLInputElement
const scope = () => screen.getByRole('textbox', { name: 'Permitted work and limits' }) as HTMLTextAreaElement

test('Codex remains the default flow and switching harnesses preserves separate drafts', () => {
  render(<WorkerSetup agents={['trial-worker']} project="demo" expanded={true}/>)
  expect((screen.getByRole('combobox', { name: 'Worker harness' }) as HTMLSelectElement).value).toBe('codex')
  expect(screen.getByRole('button', { name: 'Download setup script' })).toBeDefined()
  expect((screen.getByRole('combobox', { name: 'Account login' }) as HTMLSelectElement).value).toBe('later')
  expect(project().value).toBe('demo')
  fireEvent.change(scope(), { target: { value: 'Codex draft' } })
  fireEvent.change(project(), { target: { value: 'codex-project' } })
  choose('claude')
  expect(screen.queryByRole('button', { name: 'Download setup script' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Account login' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Download Claude preparation plan' })).toBeDefined()
  expect(project().value).toBe('demo')
  fireEvent.change(scope(), { target: { value: 'Claude draft' } })
  choose('codex')
  expect(scope().value).toBe('Codex draft')
  expect(project().value).toBe('codex-project')
  expect((screen.getByRole('combobox', { name: 'Account login' }) as HTMLSelectElement).value).toBe('later')
  choose('claude')
  expect(scope().value).toBe('Claude draft')
  console.log('Verified: Codex remains default with deferred login, and harness switches preserve independent drafts.')
})

test('closing and reopening Add worker preserves the chosen harness and its draft', () => {
  const view = render(<WorkerSetup agents={['trial-worker']} expanded={true}/>)
  choose('claude')
  fireEvent.change(scope(), { target: { value: 'Keep this reviewed scope' } })
  view.rerender(<WorkerSetup agents={['trial-worker']} expanded={false}/>)
  expect(screen.queryByRole('combobox', { name: 'Worker harness' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Download Claude preparation plan' })).toBeNull()
  view.rerender(<WorkerSetup agents={['trial-worker']} expanded={true}/>)
  expect((screen.getByRole('combobox', { name: 'Worker harness' }) as HTMLSelectElement).value).toBe('claude')
  expect(scope().value).toBe('Keep this reviewed scope')
  console.log('Verified: closing setup hides its controls without discarding the selected harness or draft.')
})


test('login and review choices retain setup even without typed scope and explicit discard resets both harnesses',()=>{
 const dirty=vi.fn()
 render(<WorkerSetup agents={['trial-worker']} project="demo" expanded onDirty={dirty}/>)
 expect(dirty).toHaveBeenLastCalledWith(false)
 fireEvent.change(screen.getByRole('combobox',{name:'Account login'}),{target:{value:'now'}})
 expect(dirty).toHaveBeenLastCalledWith(true)
 fireEvent.click(screen.getByRole('button',{name:'Discard setup drafts'}))
 expect(dirty).toHaveBeenLastCalledWith(false)
 expect((screen.getByRole('combobox',{name:'Account login'}) as HTMLSelectElement).value).toBe('later')
 fireEvent.click(screen.getByRole('checkbox'))
 expect(dirty).toHaveBeenLastCalledWith(true)
 choose('claude')
 fireEvent.change(scope(),{target:{value:'Claude draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Discard setup drafts'}))
 expect(dirty).toHaveBeenLastCalledWith(false)
 expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
 expect(project().value).toBe('demo')
 choose('claude')
 expect(scope().value).toBe('')
 console.log('Verified: login/review-only changes report a draft and explicit discard resets both harness drafts while preserving the project default.')
})
