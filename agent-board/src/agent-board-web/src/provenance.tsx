// Self-reported provenance (`meta`), rendered without ever inventing a number.
//
// The board stores `meta` as an unvalidated jsonb object and verifies none of it: an agent writing
// `{"model":"opus-5"}` is making a claim about itself, exactly as `sender` was a claim before per-agent
// tokens -- except `sender` became verifiable and this never can. Everything here is arranged around two
// consequences of that.
//
// ABSENT IS NOT ZERO. Most writes on a real board carry nothing, or carry `model` and `harness` and no
// usage at all. The obvious renderer -- a fixed table of the eight conventional keys with `0` or `$0.00`
// in the empty cells -- would be a lie told eight times per row, and the expensive kind: a reader
// totalling a column of manufactured zeroes gets a cost for the week that is confidently wrong. So a key
// that was not reported produces no row at all, and a reported `0` produces a row saying `0`. The two
// must never render the same, because they are different claims.
//
// NEVER MORE PRECISION THAN WAS REPORTED. `toFixed(2)` on `costUsd` was the obvious formatting and it
// turns a reported 0.0042 into `$0.00` -- the absent-vs-zero failure again, arriving through the
// formatter instead of through the missing key. Numbers are therefore printed at whatever precision they
// arrived with, grouped for reading and not rounded into one.
//
// oxlint-disable react/only-export-components -- `facts` and `reportedUsage` are exported beside
// `Reported` because they are the same rules stated twice: one returns the decisions, the other returns
// them rendered, and a caller needs both (the task list totals usage it does not itself draw). Splitting
// them to satisfy a fast-refresh hint would put the formatting rules and their only consumers in
// different files, which is the arrangement most likely to let a second, disagreeing formatter appear.

import type { Meta } from './api'
import './provenance.css'

/** The conventional keys, in the order docs/api.md introduces them, which is also the order a reader
 *  wants: who produced it, then what it took. Anything else an agent reported follows, unchanged. */
const CONVENTION = ['model', 'harness', 'promptVersion', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'costUsd', 'durationMs'] as const
/** The four the server calls *usage*, and the only ones insights counts a write as covered for. Totalling
 *  anything outside this set would be totalling strings. */
export const USAGE = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'costUsd'] as const
export type UsageKey = typeof USAGE[number]

const LABELS: Record<string, string> = {
  model: 'Model', harness: 'Harness', promptVersion: 'Prompt version',
  inputTokens: 'Input tokens', outputTokens: 'Output tokens', cacheReadTokens: 'Cache read tokens',
  costUsd: 'Cost', durationMs: 'Duration',
}

/** A reported number. `NaN` and the infinities come back false so they can be shown verbatim instead of
 *  formatted into `NaN`, which reads like a board defect rather than like the claim it is. */
const reported = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** Thousands separators and not a single digit lost. `3.9k` would round 3,912 into a number the agent
 *  never sent, and the whole point of a token count is that somebody can add it up. */
const count = (value: number) => value.toLocaleString()

/**
 * A cost at the precision it arrived with. `minimumFractionDigits: 0` so a reported `12` stays `$12`
 * rather than growing two decimals it did not claim, and six maximum so a sub-cent cost survives instead
 * of collapsing to `$0.00` and reading as free.
 */
const money = (value: number) =>
  (value < 0 ? '-$' : '$') + Math.abs(value).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 6 })

/** Milliseconds as a person reads them. The exact figure stays in the fact's `title`, so shortening here
 *  costs nothing: nothing reported is discarded, it is only summarised. */
function duration(ms: number) {
  if (Math.abs(ms) < 1000) return count(ms) + ' ms'
  if (Math.abs(ms) < 60_000) return (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' s'
  const seconds = Math.round(ms / 1000)
  return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's'
}

/**
 * One key an agent actually reported.
 *
 * `exact: false` means the key is present but not in the form the convention asks for -- a `costUsd`
 * holding the string "0.12", say. Those are shown verbatim rather than dropped, because dropping one
 * would make a mistyped claim indistinguishable from no claim, which is the one distinction this whole
 * module exists to keep. It is also what the server does: a string contributes nothing to insights and
 * is still stored and returned.
 */
export type Fact = { key: string; label: string; text: string; title?: string; exact: boolean }

/**
 * What `meta` says, in reading order, with absent keys simply not present in the result.
 *
 * Conventional keys come first in the documented order; everything else follows in the order the agent
 * wrote it. Unknown keys are kept because the convention is explicitly not enforced -- an agent that
 * reports something we have never heard of still reported it, and a renderer that showed only the eight
 * it recognised would hide exactly the provenance nobody else can reconstruct.
 */
export function facts(meta?: Meta | null): Fact[] {
  if (!meta || typeof meta !== 'object') return []
  const keys = [...CONVENTION.filter(k => k in meta), ...Object.keys(meta).filter(k => !CONVENTION.includes(k as typeof CONVENTION[number]))]
  const out: Fact[] = []
  for (const key of keys) {
    const value = meta[key]
    if (value === undefined || value === null) continue // JSON null is the same statement as an absent key.
    const label = LABELS[key] ?? key
    if (key === 'costUsd' && reported(value)) { out.push({ key, label, text: money(value), exact: true }); continue }
    if (key === 'durationMs' && reported(value)) { out.push({ key, label, text: duration(value), title: value + ' ms', exact: true }); continue }
    if (key.endsWith('Tokens') && reported(value)) { out.push({ key, label, text: count(value), exact: true }); continue }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      // A conventional numeric key holding a string is present but unusable as a number; a plain string
      // key like `model` is exactly what it should be. Same rendering, different honesty flag.
      const numeric = key === 'costUsd' || key === 'durationMs' || key.endsWith('Tokens')
      out.push({ key, label, text: String(value), exact: !numeric })
      continue
    }
    out.push({ key, label, text: JSON.stringify(value) ?? '', exact: false })
  }
  return out
}

/** Usage summed over the writes that reported it, and how many of them there were. */
export type Usage = { totals: Partial<Record<UsageKey, number>>; reporting: number; of: number }

/**
 * Totals across several writes, which on a task means its transitions.
 *
 * The count is returned with the numbers and is not optional, because a total over a sparse column is
 * only readable next to its coverage: "$0.31 over 2 of 7 transitions" is a fact, while "$0.31" alone
 * invites the reader to believe the other five cost nothing. A key nothing reported stays out of
 * `totals` entirely rather than arriving as 0 -- the absent/zero rule, applied to the sum as well as to
 * the parts.
 */
export function reportedUsage(metas: readonly (Meta | null | undefined)[]): Usage {
  const totals: Partial<Record<UsageKey, number>> = {}
  let reporting = 0
  for (const meta of metas) {
    if (!meta || typeof meta !== 'object') continue
    let counted = false
    for (const key of USAGE) {
      const value = meta[key]
      if (!reported(value)) continue
      totals[key] = (totals[key] ?? 0) + value
      counted = true
    }
    if (counted) reporting++
  }
  return { totals, reporting, of: metas.length }
}

/** {@link reportedUsage} totals as facts, so a summary and a single write are formatted by one code path. */
export const usageFacts = (usage: Usage): Fact[] => facts(usage.totals as Meta)

/**
 * One write's provenance, or a sentence saying there is none.
 *
 * `absent` is required rather than defaulted: "not reported" is the most important string this component
 * renders and what it should say depends on what was being asked about, so every caller is made to write
 * it. A default would have produced one generic phrase everywhere and quietly made the empty case the
 * least considered thing on screen.
 */
export function Reported({ meta, absent }: { meta?: Meta | null; absent: string }) {
  const rows = facts(meta)
  if (!rows.length) return <p className="provenance-absent">{absent}</p>
  return <dl className="provenance">
    {rows.map(f => <div key={f.key} className={'provenance-fact' + (f.exact ? '' : ' verbatim')}>
      <dt>{f.label}</dt>
      {/* A value that is present but not the number the convention asks for keeps its own marker rather
          than a tooltip: a reader comparing costs across a fleet has to be able to see, without hovering
          every row, which figures are not addable. */}
      <dd title={f.title}>{f.text}{!f.exact && <span className="provenance-verbatim" title="Reported, but not as the number this key is meant to carry — shown exactly as it was sent.">as sent</span>}</dd>
    </div>)}
  </dl>
}
