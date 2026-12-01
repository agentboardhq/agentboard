import { expect, test } from 'vitest'
import { workerRunOutcome } from './workerrunoutcome'

const outcomes = [
  ['complete', 'Finished'],
  ['continue', 'More work needed'],
  ['clarification', 'Needs clarification'],
  ['permission', 'Needs permission'],
  ['stop', 'Stopped'],
  ['failed', 'Failed'],
  ['uncertain', 'Outcome uncertain'],
] as const

test.each(outcomes)('completed outcome %s displays %s', (outcome, label) => {
  expect(workerRunOutcome('completed', JSON.stringify({ outcome }))).toBe(label)
  console.log(`Verified: completed outcome ${outcome} displays ${label}.`)
})

test.each([
  ['starting', 'Starting'],
  ['running', 'Working'],
  ['cancellation-requested', 'Stop requested'],
  ['interrupted', 'Interrupted'],
  ['awaiting-input', 'Waiting for input'],
  ['cancelled', 'Cancelled'],
  ['failed', 'Failed'],
  ['unknown', 'Unknown'],
  ['', 'Unknown'],
  ['constructor', 'Unknown'],
  ['Completed', 'Unknown'],
])('%s status retains %s regardless of the answer', (status, label) => {
  for (const answer of ['', 'malformed', ...outcomes.map(([outcome]) => JSON.stringify({ outcome }))]) {
    expect(workerRunOutcome(status, answer)).toBe(label)
  }
  console.log(`Verified: ${status} status retains ${label} regardless of the answer.`)
})

test('completed runs retain Turn finished for malformed or unknown envelopes', () => {
  const answers = [
    '', 'Finished', '{', '{"outcome":"complete",}',
    '```json\n{"outcome":"complete"}\n```',
    'null', '[]', '[{"outcome":"complete"}]', '"complete"', '42', 'true',
    '{}', '{"outcome":null}', '{"outcome":[]}', '{"outcome":{}}',
    '{"outcome":true}', '{"outcome":1}', '{"outcome":""}',
    '{"outcome":"unknown"}', '{"outcome":"Complete"}', '{"outcome":" complete "}',
    '{"outcome":"constructor"}', '{"outcome":"__proto__"}', '{"outcome":"toString"}',
  ]
  for (const answer of answers) {
    expect(workerRunOutcome('completed', answer)).toBe('Turn finished')
  }
  console.log('Verified: malformed, primitive, array and unknown envelopes retain Turn finished.')
})

test('only the top-level outcome affects a completed run label', () => {
  const otherFields = { status: 'failed', accepted: true, done: true, question: 'Ignored', result: { outcome: 'complete' } }
  expect(workerRunOutcome('completed', JSON.stringify(otherFields))).toBe('Turn finished')
  for (const [outcome, label] of outcomes) {
    expect(workerRunOutcome('completed', JSON.stringify({ outcome, ...otherFields }))).toBe(label)
  }
  console.log('Verified: unrelated fields cannot change run labels or establish task acceptance.')
})
