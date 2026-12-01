import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ClaudeWorkerSetup, claudeSetupError, claudeSetupPlan } from './ClaudeWorkerSetup'
import type { ClaudePlan } from './ClaudeWorkerSetup'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const agents = ['trial-worker', 'other-worker']
const plan: ClaudePlan = { agent: 'trial-worker', project: 'demo', channel: 'general', sender: 'agent:coordinator', task: '42', cursor: '0', authorization: 'Review the fixture only.', mode: 'review', maxBudgetUsd: '0.50', maxModelTurns: '8' }
const fields = {
  agent: 'Worker agent', project: 'Project ID', channel: 'Channel ID', sender: 'Allowed work-giver principal',
  task: 'Approved task ID', cursor: 'Last reviewed message ID', authorization: 'Permitted work and limits',
  mode: 'Trial mode', maxBudgetUsd: 'Claude budget per dispatch (USD)', maxModelTurns: 'Claude model turns per dispatch',
} satisfies Record<keyof ClaudePlan, string>
const fill = (values: ClaudePlan = plan) => {
  for (const key of Object.keys(fields) as (keyof ClaudePlan)[]) fireEvent.change(screen.getByLabelText(fields[key]), { target: { value: values[key] } })
}
const download = () => screen.getByRole('button', { name: 'Download Claude preparation plan' }) as HTMLButtonElement
const valuesIn = (text: string) => JSON.parse(text.slice(text.indexOf('{'), text.indexOf('\n}\n') + 2))

test('only an enrolled identity with complete explicit scope can produce a Claude plan', () => {
  expect(claudeSetupError(plan, agents)).toBe('')
  for (const changes of [
    { agent: '' }, { agent: 'unknown' }, { project: '' }, { channel: '' }, { project: 'demo\n' },
    { task: '' }, { task: '0' }, { task: '1,2' }, { task: '1.5' }, { task: '9007199254740992' },
    { cursor: '' }, { cursor: '-1' }, { cursor: '1\n' }, { cursor: '9007199254740992' },
    { authorization: ' \n ' }, { mode: 'unknown' as ClaudePlan['mode'] },
  ]) {
    expect(claudeSetupError({ ...plan, ...changes }, agents), JSON.stringify(changes)).not.toBe('')
    expect(() => claudeSetupPlan({ ...plan, ...changes }, agents)).toThrow()
  }
  expect(() => claudeSetupPlan(plan, [])).toThrow()
  expect(claudeSetupError({ ...plan, agent: 'trial-worker\n' }, ['trial-worker\n'])).not.toBe('')
  console.log('Verified: enrollment, complete scope, safe task/cursor integers and an explicit mode are required even outside the form.')
})

test('work-givers must be exact current principals rather than display names or legacy identities', () => {
  for (const sender of ['operator', 'agent:coordinator', 'agent:' + 'a'.repeat(80), 'human:12345678-abcd-1234-abcd-123456789abc']) {
    expect(claudeSetupError({ ...plan, sender }, agents), sender).toBe('')
  }
  for (const sender of ['', 'coordinator', 'agent:*', 'agent:' + 'a'.repeat(81), 'operator\n', ' operator', 'human:------------------------------------', 'human:12345678-ABCD-1234-abcd-123456789abc', 'human:00000000-0000-0000-0000-000000000001']) {
    expect(() => claudeSetupPlan({ ...plan, sender }, agents), sender).toThrow()
  }
  console.log('Verified: exact operator, agent and human principals are accepted; wildcard, malformed and legacy identities are refused.')
})

test('both Claude caps are mandatory and retain their inclusive runtime bounds', () => {
  for (const maxBudgetUsd of ['0.01', '100']) for (const maxModelTurns of ['1', '200']) {
    const values = valuesIn(claudeSetupPlan({ ...plan, maxBudgetUsd, maxModelTurns }, agents))
    expect(values).toMatchObject({ max_budget_usd: Number(maxBudgetUsd), max_model_turns: Number(maxModelTurns), listener_max_turns: 1, lifetime_turn_limit: 1, turn_timeout_seconds: 300 })
  }
  for (const maxBudgetUsd of ['', '0', '-1', '0.009', '100.01', 'Infinity', 'NaN', 'true', '1\n']) {
    expect(() => claudeSetupPlan({ ...plan, maxBudgetUsd }, agents), maxBudgetUsd).toThrow()
  }
  for (const maxModelTurns of ['', '0', '-1', '201', '1.5', 'Infinity', 'true', '1\n']) {
    expect(() => claudeSetupPlan({ ...plan, maxModelTurns }, agents), maxModelTurns).toThrow()
  }
  console.log('Verified: both per-process caps are required, boundaries are inclusive, and dispatch/lifetime/time limits remain distinct.')
})

test.each(Object.keys(fields) as (keyof ClaudePlan)[])('changing %s requires a fresh plan review', key => {
  render(<ClaudeWorkerSetup agents={agents}/>)
  fill()
  expect(download().disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(download().disabled).toBe(false)
  const changes: ClaudePlan = { agent: 'other-worker', project: 'other', channel: 'other', sender: 'operator', task: '43', cursor: '1', authorization: 'Different approved scope.', mode: 'execute', maxBudgetUsd: '1', maxModelTurns: '9' }
  fireEvent.change(screen.getByLabelText(fields[key]), { target: { value: changes[key] } })
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  expect(download().disabled).toBe(true)
  console.log(`Verified: changing ${key} invalidates the prior review.`)
})

test('review cannot bypass missing caps or an identity removed from the roster', () => {
  const view = render(<ClaudeWorkerSetup agents={agents}/>)
  fill({ ...plan, maxBudgetUsd: '', maxModelTurns: '' })
  fireEvent.click(screen.getByRole('checkbox'))
  expect(download().disabled).toBe(true)
  fill()
  fireEvent.click(screen.getByRole('checkbox'))
  expect(download().disabled).toBe(false)
  view.rerender(<ClaudeWorkerSetup agents={['other-worker']}/>)
  expect(download().disabled).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('enrolled')
  console.log('Verified: review does not override missing limits or current enrollment.')
})

test('downloading yields escaped plain-text scope and pilot gaps without login, execution or network activity', async () => {
  const fetch = vi.fn(() => { throw new Error('Unexpected network request') })
  vi.stubGlobal('fetch', fetch)
  const xhr = vi.spyOn(XMLHttpRequest.prototype, 'open')
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const create = vi.fn((_blob: Blob) => 'blob:reviewed-plan')
  const revoke = vi.fn()
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
  const saved: { name: string; href: string }[] = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, href: this.href })
  })
  const authorization = '<script>alert("fixture")</script> & literal\n[ ] Forged checklist\n$(Write-Host BAD) `code`\u2028end'
  render(<ClaudeWorkerSetup agents={agents}/>)
  fill({ ...plan, authorization })
  expect(create).not.toHaveBeenCalled()
  expect(screen.queryByLabelText(/password|token|credential/i)).toBeNull()
  fireEvent.click(download())
  expect(create).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(download())
  expect(create).toHaveBeenCalledTimes(1)
  expect(saved).toEqual([{ name: 'claude-worker-preparation-plan.txt', href: 'blob:reviewed-plan' }])
  const blob = create.mock.calls[0][0]
  expect(blob.type).toBe('text/plain;charset=utf-8')
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
  expect(valuesIn(text)).toMatchObject({ authorization, agent: plan.agent, sender: plan.sender, task: 42, cursor: 0, mode: 'review' })
  expect(text).not.toContain('<script>')
  expect(text).not.toContain('\n[ ] Forged checklist')
  expect(text).toContain('PLAN — not executable')
  expect(text).toContain('No real CLI trial is verified')
  expect(text).toContain('no equivalent Claude configure helper')
  expect(text).toContain('Claude quota reporting is not available')
  expect(text).toContain('Claude viewer integration remains unverified')
  expect(screen.getByRole('status').textContent).toContain('Plan downloaded only')
  expect(fetch).not.toHaveBeenCalled()
  expect(xhr).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
  expect(document.querySelector('script')).toBeNull()
  // Let the download release its object URL before restoring the browser globals.
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(revoke).toHaveBeenCalledWith('blob:reviewed-plan')
  console.log('Verified: download is inert text with literal scope and explicit gaps; no login window, network request or executable download occurs.')
})
