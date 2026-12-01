import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { ProjectModeSettings } from './ProjectMode'
import type { Api, ProjectList } from './api'
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {configurable:true, value:function(this: HTMLDialogElement) { this.open = true }})
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {configurable:true, value:function(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')) }})
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal'); Reflect.deleteProperty(HTMLDialogElement.prototype, 'close') })
const projects: ProjectList = {items:[{id:'one',name:'One',description:''},{id:'two',name:'Two',description:''}],visibility:'shared',notice:'',projectMode:{mode:'multi',project:null,version:3,notice:''}}

test('operator sees excluded inventory and cannot apply without a reviewed preview', async () => {
  const calls: string[]=[]
  const api = (async (path:string) => { calls.push(path); return {current:projects.projectMode,project:'one',confirmation:'reviewed',notice:'No data moved',inventory:[{id:'one',channels:1,messages:2,tasks:3,milestones:2,issues:5,pages:4,connections:0},{id:'two',channels:8,messages:9,tasks:10,pages:11,connections:1}]} }) as Api
  render(<ProjectModeSettings api={api} projects={projects}/>)
  fireEvent.click(screen.getByRole('button', {name: 'Project mode settings'}))
  expect(screen.queryByRole('button',{name:'Apply reviewed mode'})).toBeNull()
  fireEvent.change(screen.getByRole('combobox',{name:'Dedicated project'}),{target:{value:'one'}})
  fireEvent.click(screen.getByRole('button',{name:'Preview mode change'}))
  await screen.findByText(/Outside dedicated workflows/)
  expect(screen.getByText(/2 milestones · 5 issues/)).toBeTruthy()
  expect(calls).toEqual(['/project-mode/preview?project=one'])
  fireEvent.change(screen.getByRole('combobox',{name:'Dedicated project'}),{target:{value:'two'}})
  expect(screen.queryByRole('button',{name:'Apply reviewed mode'})).toBeNull()
  console.log('Verified: reviewing affected records precedes apply and changing the selected project invalidates the preview.')
})

test('stale preview failure keeps the mode unchanged and requires another review', async () => {
  const requests: RequestInit[]=[]
  const api=(async (_path:string,init?:RequestInit)=>{
    if(init){requests.push(init);throw new Error('Preview stale')}
    return {current:projects.projectMode,project:'one',confirmation:'reviewed',notice:'No data moved',inventory:[]}
  }) as Api
  render(<ProjectModeSettings api={api} projects={projects}/>)
  fireEvent.click(screen.getByRole('button', {name: 'Project mode settings'}))
  fireEvent.click(screen.getByRole('button',{name:'Preview mode change'}))
  await screen.findByRole('button',{name:'Apply reviewed mode'})
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button',{name:'Apply reviewed mode'}))
  await waitFor(()=>expect(screen.getByRole('alert').textContent).toContain('Preview stale'))
  expect(JSON.parse(requests[0].body as string)).toEqual({project:'one',expectedVersion:3,confirmation:'reviewed'})
  expect(screen.queryByRole('button',{name:'Apply reviewed mode'})).toBeNull()
  console.log('Verified: stale apply returns for review and sends the exact preview project/version/fingerprint.')
})


test('closing settings returns focus and reopening discards an old review', async () => {
  const api = vi.fn().mockResolvedValue({current:projects.projectMode,project:null,confirmation:'reviewed',notice:'No data moved',inventory:[]}) as unknown as Api
  render(<ProjectModeSettings api={api} projects={projects}/>)
  const trigger = screen.getByRole('button', {name:'Project mode settings'})
  fireEvent.click(trigger)
  expect(screen.getByRole('dialog', {name:'Project mode'})).toBeTruthy()
  fireEvent.click(screen.getByRole('button', {name:'Preview mode change'}))
  await screen.findByRole('button', {name:'Apply reviewed mode'})
  fireEvent.click(screen.getByRole('button', {name:'Close project mode settings'}))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  expect(screen.queryByRole('button', {name:'Apply reviewed mode'})).toBeNull()
  console.log('Verified: settings restores focus and each reopening requires a fresh impact review.')
})

test('a preview finishing after dismissal cannot authorize a newly opened dialog', async () => {
  let finish!: (value: unknown) => void
  const api = (() => new Promise<unknown>(resolve => { finish = resolve })) as unknown as Api
  render(<ProjectModeSettings api={api} projects={projects}/>)
  const trigger = screen.getByRole('button', {name:'Project mode settings'})
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', {name:'Preview mode change'}))
  fireEvent.click(screen.getByRole('button', {name:'Close project mode settings'}))
  fireEvent.click(trigger)
  await act(async () => finish({current:projects.projectMode,project:null,confirmation:'old',notice:'Old preview',inventory:[]}))
  expect(screen.queryByRole('button', {name:'Apply reviewed mode'})).toBeNull()
  expect(screen.queryByText('Old preview')).toBeNull()
  console.log('Verified: a dismissed request cannot restore a stale review in another dialog opening.')
})


test('saving requires acknowledgement and cannot be dismissed while the mutation is pending', async () => {
  let rejectWrite!: (reason: Error) => void
  const api = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init) return new Promise((_resolve, reject) => { rejectWrite = reject })
    return {current:projects.projectMode,project:'one',confirmation:'reviewed',notice:'No data moved',inventory:[]}
  }) as unknown as Api
  render(<ProjectModeSettings api={api} projects={projects}/>)
  fireEvent.click(screen.getByRole('button', {name:'Project mode settings'}))
  fireEvent.click(screen.getByRole('button', {name:'Preview mode change'}))
  const apply = await screen.findByRole('button', {name:'Apply reviewed mode'})
  expect((apply as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(apply)
  expect(api).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(apply)
  expect(api).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('status').textContent).toContain('Saving the reviewed change')
  expect((screen.getByRole('button', {name:'Applying mode…'}) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', {name:'Close'}) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', {name:'Close project mode settings'}))
  const dialog = screen.getByRole('dialog')
  const cancel = new Event('cancel', {cancelable:true})
  fireEvent(dialog, cancel)
  expect(cancel.defaultPrevented).toBe(true)
  expect((dialog as HTMLDialogElement).open).toBe(true)
  await act(async () => rejectWrite(new Error('Permission changed')))
  expect(screen.getByRole('alert').textContent).toContain('Permission changed')
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect((screen.getByRole('button', {name:'Close'}) as HTMLButtonElement).disabled).toBe(false)
  console.log('Verified: explicit acknowledgement gates saving; pending writes prevent dismissal and failures require a new review.')
})

test('a changed selection discards the previous acknowledgement', async () => {
  const api = vi.fn().mockResolvedValue({current:projects.projectMode,project:'one',confirmation:'reviewed',notice:'No data moved',inventory:[]}) as unknown as Api
  render(<ProjectModeSettings api={api} projects={projects}/>)
  fireEvent.click(screen.getByRole('button', {name:'Project mode settings'}))
  fireEvent.click(screen.getByRole('button', {name:'Preview mode change'}))
  fireEvent.click(await screen.findByRole('checkbox'))
  fireEvent.change(screen.getByRole('combobox'), {target:{value:'two'}})
  fireEvent.click(screen.getByRole('button', {name:'Preview mode change'}))
  const apply = await screen.findByRole('button', {name:'Apply reviewed mode'})
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  expect((apply as HTMLButtonElement).disabled).toBe(true)
  console.log('Verified: acknowledgement belongs only to the reviewed selection and is reset by a new preview.')
})
