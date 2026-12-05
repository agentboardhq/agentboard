// The upload switch in the browser (#671): an unanswered board asks, nothing but an explicit answer changes it,
// and a save that fails is never shown as done -- the board is read again and its answer is what appears.
import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { UploadPolicySetting, UploadSetupPrompt } from './UploadPolicy'
import { useUploadPolicy, type UploadPolicy } from './UploadPolicyState'
import type { Api } from './api'

afterEach(cleanup)

const at = (state: UploadPolicy['state'], version: number): UploadPolicy =>
  ({ state, version, updatedBy: state === 'unconfigured' ? null : 'operator', updatedAt: '2026-10-10T00:00:00Z', uploadsAllowed: state === 'enabled' })

function Harness({ api, isAdmin = true }: { api: Api; isAdmin?: boolean }) {
  const uploads = useUploadPolicy(api, isAdmin)
  return <><UploadSetupPrompt uploads={uploads}/><UploadPolicySetting uploads={uploads}/></>
}

/** A fake board: GET answers the stored policy; PUT runs `onPut`, which may change it and/or throw. */
function board(initial: UploadPolicy, onPut: (body: { expectedVersion: number; enabled: boolean }, store: { policy: UploadPolicy }) => UploadPolicy) {
  const store = { policy: initial }, puts: unknown[] = []
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    expect(path).toBe('/uploads/policy')
    if (init?.method === 'PUT') { const body = JSON.parse(String(init.body)); puts.push(body); return onPut(body, store) }
    return store.policy
  }) as unknown as Api
  return { api, puts, store }
}

test('an unanswered board asks, and only an explicit answer is sent -- with the version that was read', async () => {
  const fake = board(at('unconfigured', 0), (body, store) => (store.policy = at(body.enabled ? 'enabled' : 'disabled', 1)))
  render(<Harness api={fake.api}/>)
  const prompt = await screen.findByRole('region', { name: 'Upload setup' })
  expect(prompt.textContent).toContain('Any agent or person with access to this board can read every file')
  expect(fake.puts).toEqual([]) // showing the question sends nothing
  fireEvent.click(screen.getByRole('button', { name: 'Keep uploads off' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Upload setup' })).toBeNull())
  expect(fake.puts).toEqual([{ expectedVersion: 0, enabled: false }])
  expect(screen.getByRole('region', { name: 'Upload setting' }).textContent).toContain('File uploads: off')
  console.log('Verified: the prompt asks without saving anything, and Keep uploads off sends exactly enabled=false at the read version.')
})

test('a save that fails and did not commit stays unanswered -- uploads are not shown as on', async () => {
  const fake = board(at('unconfigured', 0), () => { throw new Error('connection reset') })
  render(<Harness api={fake.api}/>)
  fireEvent.click(within(await screen.findByRole('region', { name: 'Upload setup' })).getByRole('button', { name: 'Allow uploads' }))
  expect((await screen.findAllByRole('alert'))[0].textContent).toMatch(/was not changed/)
  expect(screen.getByRole('region', { name: 'Upload setup' })).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Upload setting' }).textContent).toContain('not chosen yet')
  console.log('Verified: a failed enable leaves the board unanswered on screen, as the board reports it, and says so.')
})

test('a save whose answer was lost after it committed shows what the board now says, not the failure', async () => {
  // The case a guessed outcome gets wrong: the server committed, the response never arrived.
  const fake = board(at('unconfigured', 0), (_body, store) => { store.policy = at('enabled', 1); throw new Error('response lost') })
  render(<Harness api={fake.api}/>)
  fireEvent.click(within(await screen.findByRole('region', { name: 'Upload setup' })).getByRole('button', { name: 'Allow uploads' }))
  await waitFor(() => expect(screen.getByRole('region', { name: 'Upload setting' }).textContent).toContain('File uploads: on'))
  expect(screen.getAllByRole('alert')[0].textContent).toMatch(/did not confirm the change, but uploads are now on/)
  console.log('Verified: after an ambiguous failure the screen shows the re-read policy -- here, uploads really on.')
})

test('a second click while a save is in flight sends nothing more, and a non-administrator never loads the setting', async () => {
  let release!: () => void
  const fake = board(at('disabled', 3), (body, store) => new Promise<UploadPolicy>(resolve => {
    release = () => resolve(store.policy = at(body.enabled ? 'enabled' : 'disabled', 4))
  }) as unknown as UploadPolicy)
  render(<Harness api={fake.api}/>)
  const allow = await screen.findByRole('button', { name: 'Allow uploads' })
  fireEvent.click(allow); fireEvent.click(allow)
  await act(async () => release())
  expect(fake.puts).toHaveLength(1)
  cleanup()
  const other = board(at('enabled', 1), () => { throw new Error('not reached') })
  render(<Harness api={other.api} isAdmin={false}/>)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(other.api).not.toHaveBeenCalled()
  expect(screen.queryByRole('region', { name: 'Upload setting' })).toBeNull()
  console.log('Verified: one save per click burst, and the setting is neither fetched nor shown for non-administrators.')
})

test('upload setup offers the canonical settings destination without changing policy',()=>{
 const open=vi.fn(),choose=vi.fn()
 render(<UploadSetupPrompt uploads={{policy:at('unconfigured',0),busy:false,error:'',choose}} onOpen={open}/>)
 fireEvent.click(screen.getByRole('link',{name:'Review upload settings'}))
 expect(open).toHaveBeenCalledOnce()
 expect(choose).not.toHaveBeenCalled()
 expect(screen.getByText(/Board settings → Uploads/)).toBeTruthy()
 console.log('Verified: upload guidance links directly to settings and navigation changes no policy.')
})
