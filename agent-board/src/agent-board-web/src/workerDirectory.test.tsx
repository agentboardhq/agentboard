import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useWorkerDirectory } from './workerDirectory'
import type { Api } from './api'
afterEach(cleanup)

test('only identity-matched runtime evidence marks a worker, including stopped workers', async () => {
  const api = vi.fn(async (path: string) => {
    const id = path.split('/')[2]
    return {agentId: id === 'spoof' ? 'other' : id, snapshot: id === 'ordinary' ? null : {status:'stopped'}}
  }) as Api
  const { result } = renderHook(() => useWorkerDirectory(api, ['worker','ordinary','spoof'], true))
  await waitFor(() => expect(result.current.has('worker')).toBe(true))
  expect([...result.current]).toEqual(['worker'])
  console.log('Verified: a stopped host identifies a worker; names and mismatched telemetry do not.')
})

test('unauthorized readers never request worker telemetry', () => {
  const api = vi.fn() as Api
  const {result} = renderHook(() => useWorkerDirectory(api, ['worker'], false))
  expect(api).not.toHaveBeenCalled()
  expect(result.current.size).toBe(0)
  console.log('Verified: worker discovery retains the admin boundary.')
})
