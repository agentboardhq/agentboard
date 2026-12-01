import { expect, test } from 'vitest'
import { deriveWorkerSession, WORKER_SESSION_FRESHNESS_MS } from './workersessionmodel'
import type { WorkerSessionInput } from './workersessionmodel'

const now = Date.parse('2026-11-08T12:00:00Z')
const at = (age = 0) => new Date(now - age).toISOString()
function fixture(): WorkerSessionInput {
  return { now, host: { status: 'working', observedAt: at(), receivedAt: at(), stale: false },
    activity: { runId: 'run-123', taskId: 1120, status: 'running', observedAt: at(), receivedAt: at(),
      control: { messageId: 2730, channel: 'proj-agentboard', mode: 'run', canSteer: true } },
    activityReadFailed: false }
}
const noActions = { answer: null, steer: null, stop: null }

test.each(['Z', '+00:00'])('UTC %s wire timestamps accept zero through seven fractional digits', zone => {
  for (const fraction of ['', '.1', '.12', '.123', '.1234', '.12345', '.123456', '.1234567']) {
    const input = fixture()
    const value = `2026-11-08T11:59:59${fraction}${zone}`
    for (const source of ['host', 'activity'] as const) {
      input[source]!.observedAt = value
      input[source]!.receivedAt = value
    }
    const model = deriveWorkerSession(input)
    expect(model.worker.freshness).toBe('fresh')
    expect(model.run.freshness).toBe('fresh')
    expect(model.actions.stop).not.toBeNull()
    expect(model.actions.steer).not.toBeNull()
  }
  console.log(`Verified: UTC ${zone} accepts all supported .NET fractional precisions.`)
})

test.each(['starting', 'cancellation-requested', 'interrupted'])('%s remains distinct without inventing controls or completion', status => {
  for (const age of [0, 600_000]) {
    for (const mode of ['run', 'clarification'] as const) {
      const input = fixture()
      input.activity!.status = status
      input.activity!.observedAt = at(age)
      input.activity!.control!.mode = mode
      const model = deriveWorkerSession(input)
      expect(model.run.state).toBe(status)
      expect(model.actions).toEqual(noActions)
      expect(model.attention).toBe('none')
    }
  }
  console.log(`Verified: ${status} survives fresh and stale reports without granting controls or task acceptance.`)
})

test('sub-millisecond observation ordering cannot be hidden by normalization', () => {
  const input = fixture()
  input.activity!.observedAt = '2026-11-08T11:59:59.1234567+00:00'
  input.activity!.receivedAt = '2026-11-08T11:59:59.1234566Z'
  expect(deriveWorkerSession(input).run.freshness).toBe('unknown')
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  console.log('Verified: normalization preserves timestamp ordering checks below a millisecond.')
})

test('fresh active evidence preserves the exact target without mutating input', () => {
  const input = fixture(), before = JSON.stringify(input)
  const model = deriveWorkerSession(input)
  expect(model.actions.steer).toEqual({ mode: 'run', runId: 'run-123', taskId: 1120, messageId: 2730, channel: 'proj-agentboard' })
  expect(model.actions.stop).toEqual(model.actions.steer)
  expect(model.actions.answer).toBeNull()
  expect(model.worker).toEqual({ freshness: 'fresh', lifecycle: 'working' })
  expect(deriveWorkerSession(input)).toEqual(model)
  expect(JSON.stringify(input)).toBe(before)
  console.log('Verified: fresh controls preserve correlation and derivation is pure.')
})

test('absent activity never implies idle and stale hosts never imply offline', () => {
  const input = fixture()
  input.activity = null
  expect(deriveWorkerSession(input).run.state).toBe('unknown')
  input.host!.stale = true
  expect(deriveWorkerSession(input).worker).toEqual({ freshness: 'stale', lifecycle: 'unknown' })
  input.host = null
  expect(deriveWorkerSession(input).worker).toEqual({ freshness: 'unknown', lifecycle: 'unknown' })
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  console.log('Verified: missing or stale evidence cannot establish idle or offline.')
})

test.each(['host', 'activity'] as const)('%s requires both timestamps within the inclusive five-minute boundary', source => {
  for (const field of ['observedAt', 'receivedAt'] as const) {
    const input = fixture()
    input[source]!.observedAt = at(WORKER_SESSION_FRESHNESS_MS)
    input[source]!.receivedAt = at(WORKER_SESSION_FRESHNESS_MS)
    expect(deriveWorkerSession(input).actions.stop).not.toBeNull()
    input[source]![field] = at(WORKER_SESSION_FRESHNESS_MS + 1)
    expect(deriveWorkerSession(input).actions).toEqual(noActions)
  }
  console.log(`Verified: both ${source} timestamps bound live controls to five minutes.`)
})

test('disconnect and reconnect cannot revive cached live activity', () => {
  const input = fixture()
  input.activityReadFailed = true
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  input.activityReadFailed = false
  input.activity!.observedAt = at(600_000)
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  input.activity!.observedAt = at()
  expect(deriveWorkerSession(input).actions.stop).not.toBeNull()
  console.log('Verified: reconnect requires fresh activity before live controls return.')
})

test.each(['completed', 'failed', 'cancelled'])('%s execution remains terminal and never grants controls', status => {
  const input = fixture()
  input.activity!.status = status
  for (const mode of ['run', 'clarification'] as const) {
    input.activity!.control!.mode = mode
    const model = deriveWorkerSession(input)
    expect(model.run.state).toBe(status)
    expect(model.actions).toEqual(noActions)
    expect(model.attention).toBe(status === 'completed' ? 'review-needed' : status === 'failed' ? 'failed' : 'none')
  }
  console.log(`Verified: ${status} is execution evidence, never task acceptance or a live target.`)
})

test('durable clarification survives stale or missing host but requires a successful activity read', () => {
  const input = fixture()
  input.activity!.status = 'awaiting-input'
  input.activity!.control!.mode = 'clarification'
  input.activity!.observedAt = at(86_400_000)
  input.activity!.receivedAt = at(86_400_000)
  input.host!.stale = true
  const expected = { mode: 'clarification', runId: 'run-123', taskId: 1120, messageId: 2730, channel: 'proj-agentboard' }
  expect(deriveWorkerSession(input).actions).toEqual({ answer: expected, stop: expected, steer: null })
  input.host = null
  expect(deriveWorkerSession(input).actions.answer).toEqual(expected)
  input.activityReadFailed = true
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  console.log('Verified: durable decisions outlive live freshness without bypassing failed reads.')
})

test.each(['invalid', '', '2026-02-30T12:00:00Z', '2026-11-08', at(-1),
  '2026-02-30T12:00:00.1234567+00:00', '2026-02-29T12:00:00.1234Z',
  '2026-11-08T11:59:59.1234567', '2026-11-08T11:59:59.12345678Z',
  '2026-11-08T11:59:59.1234+01:00', '2026-11-08T24:00:00.0000000+00:00',
  '2026-11-08T12:00:00.0000001Z', '2026-11-08T12:00:00.0000001+00:00',
  '2026-11-08T12:00:01.1234567+00:00',
])('invalid or future timestamp %s never grants controls', value => {
  for (const source of ['host', 'activity'] as const) {
    for (const field of ['observedAt', 'receivedAt'] as const) {
      const input = fixture()
      input[source]![field] = value
      expect(deriveWorkerSession(input).actions).toEqual(noActions)
      if (source === 'activity') {
        input.activity!.status = 'awaiting-input'
        input.activity!.control!.mode = 'clarification'
        expect(deriveWorkerSession(input).actions).toEqual(noActions)
      }
    }
  }
  console.log(`Verified: timestamp ${JSON.stringify(value)} cannot unlock actions.`)
})

test('malformed targets, flags, clock and unrecognized states fail closed', () => {
  const mutations: ((input: WorkerSessionInput) => void)[] = [
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].flatMap(id => [
      (input: WorkerSessionInput) => { input.activity!.taskId = id },
      (input: WorkerSessionInput) => { input.activity!.control!.messageId = id },
    ]),
    ...['', ' ', ' channel', 'two words', 'bad\n'].flatMap(value => [
      (input: WorkerSessionInput) => { input.activity!.runId = value },
      (input: WorkerSessionInput) => { input.activity!.control!.channel = value },
    ]),
    input => { input.activity!.taskId = null },
    input => { input.activity!.control = null },
    input => { input.activity!.status = 'constructor' },
    input => { input.host!.status = 'unknown' },
    input => { input.host!.status = 'stopped' },
    input => { input.now = NaN },
    input => { input.now = Infinity },
    input => { input.activity!.control!.canSteer = 'true' as unknown as boolean },
    input => { input.host!.stale = 'false' as unknown as boolean },
    input => { input.activityReadFailed = undefined as unknown as boolean },
    input => { input.activity!.control!.mode = 'permission' as 'run' },
  ]
  for (const mutate of mutations) {
    const input = fixture()
    mutate(input)
    expect(deriveWorkerSession(input).actions).toEqual(noActions)
  }
  console.log('Verified: malformed correlation, flags, clock and unknown states cannot grant controls.')
})

test('attention and steering capability never imply permission or task approval', () => {
  const input = fixture()
  input.activity!.control!.canSteer = false
  input.host!.status = 'awaiting-input'
  const model = deriveWorkerSession(input)
  expect(model.attention).toBe('input-needed')
  expect(model.actions.steer).toBeNull()
  expect(model.actions.answer).toBeNull()
  expect(model.actions.stop).not.toBeNull()
  input.activity!.status = 'permission'
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  console.log('Verified: attention does not approve tools, budgets or tasks; unsupported permission status grants no actions.')
})


test('conversation targets preserve their namespace and reject mixed channel evidence', () => {
  const input = fixture()
  input.activity!.control!.transport = 'conversation'
  input.activity!.control!.channel = ''
  expect(deriveWorkerSession(input).actions.stop).toMatchObject({ transport: 'conversation', channel: '', taskId: 1120, messageId: 2730 })
  input.activity!.control!.channel = 'proj-agentboard'
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  input.activity!.control!.channel = ''
  input.activity!.control!.transport = 'channel'
  expect(deriveWorkerSession(input).actions).toEqual(noActions)
  console.log('Verified: conversation IDs and channel message IDs remain separate control namespaces.')
})
