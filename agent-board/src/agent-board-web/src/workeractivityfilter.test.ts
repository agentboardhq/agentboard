import { expect, test } from 'vitest'
import { classifyWorkerActivity, filterWorkerActivity, workerActivityFilters } from './workeractivityfilter'

test.each([
  ['starting', 'active', 'Starting'],
  ['cancellation-requested', 'needs-attention', 'Stop requested'],
  ['interrupted', 'needs-attention', 'Interrupted'],
  ['running', 'active', 'Working'],
  ['awaiting-input', 'needs-attention', 'Waiting for input'],
  ['failed', 'needs-attention', 'Failed'],
  ['cancelled', 'cancelled', 'Cancelled'],
  ['unknown', 'needs-attention', 'Unknown'],
  ['', 'needs-attention', 'Unknown'],
  ['Completed', 'needs-attention', 'Unknown'],
  ['constructor', 'needs-attention', 'Unknown'],
])('reported %s status retains its category regardless of answer', (status, category, outcomeLabel) => {
  for (const answer of ['{"outcome":"complete"}', '{"outcome":"failed"}', '{"outcome":"stop"}', 'invalid']) {
    expect(classifyWorkerActivity({ status, answer })).toEqual({ category, outcomeLabel })
  }
  console.log(`Verified: ${status} status takes precedence over the answer.`)
})

test.each([
  ['complete', 'finished', 'Finished'],
  ['continue', 'needs-attention', 'More work needed'],
  ['clarification', 'needs-attention', 'Needs clarification'],
  ['permission', 'needs-attention', 'Needs permission'],
  ['stop', 'needs-attention', 'Stopped'],
  ['failed', 'needs-attention', 'Failed'],
  ['uncertain', 'needs-attention', 'Outcome uncertain'],
])('completed %s preserves its distinct outcome label', (outcome, category, outcomeLabel) => {
  expect(classifyWorkerActivity({ status: 'completed', answer: JSON.stringify({ outcome }) }))
    .toEqual({ category, outcomeLabel })
  console.log(`Verified: ${outcome} retains ${outcomeLabel} within ${category}, without asserting acceptance.`)
})

test('malformed and unknown outcomes never count as successful completion', () => {
  for (const answer of [undefined, null, 1, {}, [], '', '{', 'complete', 'null', '[]', '42', 'true',
    '"complete"', '{}', '{"outcome":null}', '{"outcome":{}}', '{"outcome":[]}',
    '{"outcome":true}', '{"outcome":1}', '{"outcome":"Complete"}', '{"outcome":" complete "}',
    '{"outcome":"accepted"}', '{"outcome":"wait_for_child"}', '{"outcome":"constructor"}',
    '{"outcome":"__proto__"}', '{"result":{"outcome":"complete"},"accepted":true}',
    '```json\n{"outcome":"complete"}\n```']) {
    expect(classifyWorkerActivity({ status: 'completed', answer }))
      .toEqual({ category: 'needs-attention', outcomeLabel: 'Turn finished' })
  }
  for (const record of [null, undefined, {}, { status: null }, { status: 1 }, { status: {} }]) {
    expect(classifyWorkerActivity(record)).toEqual({ category: 'needs-attention', outcomeLabel: 'Unknown' })
  }
  console.log('Verified: malformed records and unknown outcomes need attention and never establish success.')
})

test('all filters expose zero loaded counts for empty input', () => {
  for (const { id } of workerActivityFilters) {
    expect(filterWorkerActivity([], id)).toEqual({ basis: 'loaded-records', items: [], visibleCount: 0,
      counts: { all: 0, active: 0, 'needs-attention': 0, finished: 0, cancelled: 0 } })
  }
  console.log('Verified: every empty filter exposes zero counts with a loaded-records basis.')
})

test('mixed loaded records retain order, identity and duplicates with deterministic counts', () => {
  const running = Object.freeze({ runId: 'duplicate', status: 'running', answer: '' })
  const records = Object.freeze([
    Object.freeze({ runId: 'duplicate', status: 'completed', answer: '{"outcome":"complete"}' }),
    running,
    Object.freeze({ status: 'completed', answer: '{"outcome":"clarification"}' }),
    Object.freeze({ status: 'failed', answer: '' }),
    Object.freeze({ status: 'cancelled', answer: '' }),
    running,
    Object.freeze({ status: 'completed', answer: '{"outcome":"stop"}' }),
    Object.freeze({ status: 'completed', answer: 'unreadable' }),
  ])
  const expected = { all: [...records], active: [records[1], records[5]],
    'needs-attention': [records[2], records[3], records[6], records[7]],
    finished: [records[0]], cancelled: [records[4]] }
  for (const { id } of workerActivityFilters) {
    const result = filterWorkerActivity(records, id)
    expect(result.basis).toBe('loaded-records')
    expect(result.counts).toEqual({ all: 8, active: 2, 'needs-attention': 4, finished: 1, cancelled: 1 })
    expect(result.items).toEqual(expected[id])
    result.items.forEach((item, index) => expect(item).toBe(expected[id][index]))
    expect(result.visibleCount).toBe(expected[id].length)
    expect(filterWorkerActivity(records, id)).toEqual(result)
  }
  expect(filterWorkerActivity(records).items).toEqual(records)
  expect(filterWorkerActivity(records.slice(0, 2)).counts.all).toBe(2)
  console.log('Verified: filters preserve frozen records, order and duplicates; counts use only supplied loaded records.')
})

test('unrelated record fields are never inspected for matching', () => {
  const record = { status: 'running', answer: '',
    get events(): never { throw new Error('Events must not be inspected') },
    get reasoning(): never { throw new Error('Reasoning must not be inspected') },
  }
  expect(filterWorkerActivity([record], 'active').items[0]).toBe(record)
  console.log('Verified: filtering does not search event text or reasoning.')
})
