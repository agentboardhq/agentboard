import { afterEach, expect, it, vi } from 'vitest'
import { createApi } from './api'

afterEach(() => vi.unstubAllGlobals())
it('sends one selected project while preserving explicit scope for all-project pickers', async () => {
  const fetcher = vi.fn().mockImplementation(async () => new Response('{}', {status: 200}))
  vi.stubGlobal('fetch', fetcher)
  await createApi('test', 'example')('/issues?project=example&status=reported')
  let url = new URL(fetcher.mock.calls[0][0], 'http://localhost')
  expect(url.searchParams.getAll('project')).toEqual(['example'])
  expect(url.searchParams.get('status')).toBe('reported')
  await createApi('test')('/tasks?project=other')
  url = new URL(fetcher.mock.calls[1][0], 'http://localhost')
  expect(url.searchParams.getAll('project')).toEqual(['other'])
  console.log('Verified: scoped clients send one project and unscoped pickers retain explicit scope')
})
