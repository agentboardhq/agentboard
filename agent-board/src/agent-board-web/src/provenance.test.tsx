// Rendering a claim an agent made about itself. The board verifies none of `meta`, so the only thing
// this layer can get wrong is telling a reader something the agent never said -- a zero nobody reported,
// a precision nobody claimed, or a key quietly dropped. Every test below is one of those three.
import { afterEach, expect, test } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Reported, facts, reportedUsage, usageFacts } from './provenance'

afterEach(cleanup)

const text = (key: string, meta: Record<string, unknown>) => facts(meta).find(f => f.key === key)?.text

/// The failure this exists to prevent. Most writes on a real board carry `model` and `harness` and no
/// usage at all, so a renderer that fills the gaps with 0 manufactures a cost for every one of them --
/// and a reader totalling that column gets a number for the week that is confidently wrong.
test('a key nobody reported is absent, while a reported zero is a zero', () => {
  expect(facts({ model: 'opus-5' }).map(f => f.key), 'nothing is invented for the keys that were not sent')
    .toEqual(['model'])
  expect(text('outputTokens', { outputTokens: 0 }), 'but a truthful zero survives as a zero').toBe('0')
  expect(text('costUsd', { costUsd: 0 }), 'including a cost that really was zero').toBe('$0')
  expect(facts({ costUsd: null }).length, 'JSON null is the same statement as an absent key').toBe(0)
  expect(facts(null).length).toBe(0)
  console.log('Verified: an unreported key renders nothing at all, and a reported 0 renders as 0.')
})

/// toFixed(2) was the obvious formatting and it turns a real 0.0042 into "$0.00", which reads as free.
/// That is the absent-vs-zero lie arriving through the formatter instead of through a missing key.
test('a cost is shown at the precision it was reported with, never rounded into $0.00', () => {
  expect(text('costUsd', { costUsd: 0.0042 })).toBe('$' + (0.0042).toLocaleString(undefined, { maximumFractionDigits: 6 }))
  expect(text('costUsd', { costUsd: 12 }), 'and gains no decimals it never claimed').toBe('$12')
  expect(text('outputTokens', { outputTokens: 3900 }), 'a token count keeps every digit').toBe((3900).toLocaleString())
  console.log('Verified: sub-cent costs survive, whole costs grow no decimals, token counts lose no digit.')
})

/// The server stores a `costUsd` holding the string "0.12" and counts it towards nothing. Dropping it
/// here would make a mistyped claim indistinguishable from no claim -- the exact distinction this module
/// defends -- so it is shown, and marked as not being the number the key is meant to carry.
test('a value present but not the number its key wants is shown as sent, not dropped and not counted', () => {
  const [fact] = facts({ costUsd: '0.12' })
  expect(fact.text, 'the claim is still on screen').toBe('0.12')
  expect(fact.exact, 'and is marked as not the number the convention asks for').toBe(false)
  expect(reportedUsage([{ costUsd: '0.12' }]), 'while contributing nothing to a total')
    .toEqual({ totals: {}, reporting: 0, of: 1 })
  console.log('Verified: a non-numeric usage value is displayed verbatim and never summed.')
})

/// The convention is documented, aggregated and explicitly never enforced. A renderer showing only the
/// eight keys it recognises would hide exactly the provenance nobody else can reconstruct.
test('a key the convention never heard of is still shown, after the ones it did', () => {
  const keys = facts({ region: 'eu', outputTokens: 10, model: 'opus-5' }).map(f => f.key)
  expect(keys, 'conventional keys in documented order first, then whatever else was reported')
    .toEqual(['model', 'outputTokens', 'region'])
  console.log('Verified: unrecognised meta keys are rendered rather than silently discarded.')
})

/// A total over a sparse column is only readable next to its coverage: "$0.31" across seven transitions
/// of which two reported invites the reader to conclude the other five were free.
test('a usage total reports how many writes it covers, and omits keys nothing reported', () => {
  const usage = reportedUsage([null, { model: 'opus-5' }, { outputTokens: 10, costUsd: 0.2 }, { outputTokens: 5 }])
  expect(usage.reporting, 'only the writes that carried a usage number count as reporting').toBe(2)
  expect(usage.of, 'out of every write considered').toBe(4)
  expect(usage.totals, 'inputTokens is absent because nothing reported it — not 0')
    .toEqual({ outputTokens: 15, costUsd: 0.2 })
  expect(usageFacts(usage).map(f => f.label), 'and the summary formats through the same code path')
    .toEqual(['Output tokens', 'Cost'])
  console.log('Verified: totals cover only reported writes, name their coverage, and invent no keys.')
})

test('a write with no provenance says so in words rather than showing empty numbers', () => {
  const { container } = render(<Reported meta={null} absent="No provenance reported for this transition."/>)
  expect(screen.getByText('No provenance reported for this transition.')).toBeTruthy()
  expect(container.querySelector('dd'), 'no value row exists to be misread as zero').toBeNull()
  expect(container.textContent, 'and no digit appears anywhere').not.toMatch(/\d/)
  console.log('Verified: absent provenance renders as a sentence, with no numeric row of any kind.')
})

/// Milliseconds are shortened for reading, so the exact figure has to stay reachable: shortening is a
/// summary, and a summary that discards what it summarised is a loss.
test('a duration is readable and still carries the figure that was reported', () => {
  expect(text('durationMs', { durationMs: 850 })).toBe('850 ms')
  expect(text('durationMs', { durationMs: 12_400 })).toBe((12.4).toLocaleString() + ' s')
  expect(text('durationMs', { durationMs: 200_000 })).toBe('3m 20s')
  expect(facts({ durationMs: 200_000 })[0].title, 'the reported milliseconds survive on the element').toBe('200000 ms')
  console.log('Verified: durations read in human units while the reported milliseconds remain available.')
})
