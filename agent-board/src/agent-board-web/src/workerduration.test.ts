import { expect, test } from 'vitest'
import { workerDuration } from './workerduration'

test.each([NaN, Infinity, -Infinity, -1, -0.001, -Number.MAX_VALUE])(
  'invalid duration %s is unavailable',
  (milliseconds) => {
    expect(workerDuration(milliseconds)).toBe('Unavailable')
    console.log(`Verified: invalid duration ${milliseconds} is unavailable.`)
  },
)

test.each([0, -0, Number.MIN_VALUE, 0.5, 999, 999.999])(
  'nonnegative duration %s below one second is labeled explicitly',
  (milliseconds) => {
    expect(workerDuration(milliseconds)).toBe('Less than a second')
    console.log(`Verified: ${milliseconds}ms is less than a second.`)
  },
)

test.each([
  [1000, '1s'],
  [1000.5, '1s'],
  [1999.999, '1s'],
  [59000, '59s'],
  [59999.999, '59s'],
  [60000, '1m 0s'],
  [60000.5, '1m 0s'],
  [60999.999, '1m 0s'],
  [61000, '1m 1s'],
  [3599999.999, '59m 59s'],
  [3600000, '1h 0m'],
  [3600000.5, '1h 0m'],
  [3659999.999, '1h 0m'],
  [3660000, '1h 1m'],
  [7500000, '2h 5m'],
  [7559999.999, '2h 5m'],
  [86400000, '24h 0m'],
  [360000420000, '100000h 7m'],
] as const)('duration %s displays %s with truncated smaller units and unbounded hours', (milliseconds, expected) => {
  expect(workerDuration(milliseconds)).toBe(expected)
  console.log(`Verified: ${milliseconds}ms displays ${expected}.`)
})
