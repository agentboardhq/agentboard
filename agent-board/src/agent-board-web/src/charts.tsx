// Hand-rolled inline SVG chart primitives. No charting library: the shapes here are four, the
// project has five dependencies, and a library would arrive with its own visual language.
//
// Every chart is a single <svg> with a fixed viewBox and width:100%, so it scales with its card
// instead of being measured. Coordinates below are viewBox units, not pixels.
//
// Rules these follow, and the reason each one is not negotiable: bars start at zero (a truncated
// baseline lies about the ratio between two bars); values are printed or reachable in the card's
// values table (a tooltip must never be the only way to read a number); no series is identified by
// colour alone (every legend entry and every tooltip row carries its name); gridlines are solid
// hairlines a shade off the surface (dashes read as thresholds).

import { useState } from 'react'
import type { KeyboardEvent } from 'react'

const W = 640
const AXIS = 'var(--board-border, #dfe3ec)', GRID = 'var(--board-surface-alt, #f0f2f7)', INK = 'var(--board-muted, #6c7a91)', LABEL = 'var(--board-muted, #8590a3)', MUTED = 'var(--board-muted, #a2abbb)'
const SURFACE = 'var(--board-surface, #ffffff)'

// Series colours, snapped from the board's own palette to the nearest step that clears the chroma
// floor -- the product's own greens and tans read as gray at bar size -- then validated as an ordered
// set against the white card: worst adjacent CVD ΔE 20.3, worst adjacent normal-vision ΔE 23.4, all
// four >= 3:1 contrast. The palette each one came from is the message-kind chips in App.css, and the
// tie is still checkable by hue: `.kind.update` #538574 -> SERIES_UPDATE, `.kind.question` #967542 ->
// SERIES_QUESTION and `.kind.handoff` #7863b4 -> SERIES_HANDOFF each sit within 2 degrees of hue of
// the constant below and differ from it mainly in saturation, which is where clearing the floor went
// (23% -> 74% for update, 39% -> 81% for question, 35% -> 43% for handoff, which started closest).
// Message has no chip colour of its own -- plain `.kind` is gray -- so SERIES_MESSAGE takes the indigo
// accent instead, and is the same hex as `.primary`, #576bd5.
//
// This comment used to name the `.tone-*` avatars as a fourth source. They are gone: the initials-on-
// a-tone avatars were replaced by generated ones (Avatar.tsx), and that file's palette answers the
// opposite constraint -- seven cool, low-chroma tones picked to stay quieter than the `.observed-pill`
// colours, where these four have to hold a white card at 12 units of bar. So do not re-derive anything
// here from an avatar, and do not read the two sets as a family; they are unrelated on purpose.
//
// The chip hexes are restated above rather than imported, which is the trade this pays for: a shared
// constant would be one edit instead of two, but it would also assert that a chip colour and a bar
// colour must stay equal, and they must not -- a bar wants the chroma that the chip, sitting on its
// own tinted background behind 8px text, would be shouting at.
//
// The order update -> message -> question -> handoff IS the colourblind-safety mechanism: it is
// what keeps the two hues that could collide from ever touching in a stack. Do not shuffle it.
//
// Exported one at a time rather than as an object because a single constant export is the only
// shape that keeps Fast Refresh working in a file that also exports components.
export const SERIES_UPDATE = '#158a5e'
export const SERIES_MESSAGE = '#576bd5'
export const SERIES_QUESTION = '#c07f14'
export const SERIES_HANDOFF = '#7a5fc0'
/** One series, nominal categories: every bar takes this, never a ramp by value. */
export const SERIES_BAR = '#576bd5'
/** Reserved status meaning -- stalled, overdue, throttled. Never a fifth series colour, and never
 *  the only thing saying so: every bar wearing it also carries the word. */
export const SERIES_ALERT = '#d03b3b'

type Row = { color?: string; label: string; value: string }
type Tip = { x: number; y: number; title: string; rows: Row[] } | null

/**
 * Ticks from zero to a round number at or above `max`. The step is held to whole units and to the
 * 1/2/5 family because every series on this board is a count -- messages, hours, tokens, failures --
 * and an axis that reads 0 · 2.5 · 5 either shows a half message or, once formatted, rounds itself
 * into a lie.
 */
function scale(max: number, count = 4): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] }
  const rough = max / count
  const mag = 10 ** Math.floor(Math.log10(rough))
  const step = Math.max(1, ([1, 2, 5, 10].find(s => s * mag >= rough - 1e-9) ?? 10) * mag)
  const top = Math.ceil(max / step - 1e-9) * step
  const ticks: number[] = []
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v)
  return { top, ticks }
}

/** A bar with a 4-unit rounded data-end and a square baseline end. */
const hbar = (x: number, y: number, w: number, h: number) => {
  const r = Math.min(4, w)
  return `M${x} ${y}h${w - r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}H${x}z`
}
const vbar = (x: number, y: number, w: number, h: number, round: boolean) => {
  const r = round ? Math.min(3, h, w / 2) : 0
  if (!r) return `M${x} ${y}h${w}v${h}h${-w}z`
  return `M${x} ${y + h}V${y + r}a${r} ${r} 0 0 1 ${r} ${-r}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}V${y + h}z`
}

const clip = (text: string, max: number) => text.length > max ? text.slice(0, Math.max(1, Math.floor(max) - 1)) + '…' : text
const dayLabel = (day: string) => new Date(day + 'T00:00:00Z')
  .toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' })

/** Positioned in percentages of the viewBox, which is exactly the wrapper's box: the svg fills the
 *  width and its height is the aspect ratio, so there is no letterboxing to correct for. */
function Tooltip({ tip, height }: { tip: Tip; height: number }) {
  if (!tip) return null
  const left = Math.min(88, Math.max(12, (tip.x / W) * 100))
  return <div className="chart-tip" style={{ left: left + '%', top: (tip.y / height) * 100 + '%' }}>
    <strong>{tip.title}</strong>
    {tip.rows.map(r => <span key={r.label}>
      {r.color && <i style={{ background: r.color }}/>}<em>{r.value}</em>{r.label}
    </span>)}
  </div>
}

export function Legend({ items }: { items: { label: string; color: string; note?: string }[] }) {
  return <ul className="chart-legend">{items.map(i => <li key={i.label}>
    <i style={{ background: i.color }}/>{i.label}{i.note && <small>{i.note}</small>}
  </li>)}</ul>
}

/**
 * Ranked horizontal bars — the workhorse. `threshold` draws a labelled cutoff rule (the stalled or
 * overdue line), which is the whole point on the lag charts: a bar's length only means something
 * next to the number that makes it an incident.
 */
export function BarList({ items, format, axis, threshold, thresholdLabel, gutter = 150 }: {
  items: { key: string; label: string; value: number; sub?: string; alert?: boolean; detail?: Row[] }[]
  format: (n: number) => string
  axis: string
  threshold?: number
  thresholdLabel?: string
  gutter?: number
}) {
  const [tip, setTip] = useState<Tip>(null)
  const rowH = 30, top = threshold === undefined ? 8 : 22, bottom = 30
  const x0 = gutter, x1 = W - 78, plotW = x1 - x0
  const height = top + items.length * rowH + bottom
  const axisY = top + items.length * rowH
  const { top: domain, ticks } = scale(Math.max(...items.map(i => i.value), threshold ?? 0))
  const at = (v: number) => x0 + (v / domain) * plotW
  const cut = threshold === undefined ? null : at(threshold)

  return <div className="chart-wrap">
    <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="xMinYMid meet" role="img"
      aria-label={`Ranked bar chart. ${axis}. ${items.length} rows.`} onPointerLeave={() => setTip(null)}>
      {ticks.map(t => <line key={t} x1={at(t)} x2={at(t)} y1={top} y2={axisY} stroke={GRID} strokeWidth={1}/>)}
      {items.map((item, i) => {
        const y = top + i * rowH, mid = y + rowH / 2
        const w = Math.max(item.value > 0 ? 2 : 0, (item.value / domain) * plotW)
        const colour = item.alert ? SERIES_ALERT : SERIES_BAR
        return <g key={item.key}>
          {/* Clipped to what the gutter can hold at each font size, so a long agent id or page
              title is shortened by measurement rather than overprinting the bars. */}
          <text x={gutter - 10} y={item.sub ? mid - 2 : mid + 3.5} textAnchor="end" fontSize={10.5} fill={INK}>{clip(item.label, (gutter - 12) / 5.3)}</text>
          {item.sub && <text x={gutter - 10} y={mid + 9} textAnchor="end" fontSize={8.5} fill={MUTED}>{clip(item.sub, (gutter - 12) / 4.3)}</text>}
          {w > 0 && <path d={hbar(x0, mid - 6, w, 12)} fill={colour}/>}
          <text x={x0 + w + 7} y={mid + 3.5} fontSize={10} fill={item.alert ? SERIES_ALERT : INK} fontWeight={600}>{format(item.value)}</text>
          <rect x={0} y={y} width={W} height={rowH} fill="transparent" tabIndex={0}
            aria-label={`${item.label}: ${format(item.value)}${item.sub ? '. ' + item.sub : ''}`}
            onFocus={() => setTip({ x: at(item.value), y: mid - 12, title: item.label, rows: item.detail ?? [{ color: colour, label: axis, value: format(item.value) }] })}
            onBlur={() => setTip(null)}
            onPointerMove={() => setTip({ x: at(item.value), y: mid - 12, title: item.label, rows: item.detail ?? [{ color: colour, label: axis, value: format(item.value) }] })}/>
        </g>
      })}
      {cut !== null && <>
        <line x1={cut} x2={cut} y1={top - 8} y2={axisY} stroke={SERIES_ALERT} strokeWidth={1}/>
        <text x={Math.min(cut + 5, W - 6)} y={top - 11} fontSize={8.5} fill={SERIES_ALERT} textAnchor={cut > W - 140 ? 'end' : 'start'}>{thresholdLabel}</text>
      </>}
      <line x1={x0} x2={x1} y1={axisY + 0.5} y2={axisY + 0.5} stroke={AXIS} strokeWidth={1}/>
      {ticks.map(t => <text key={t} x={at(t)} y={axisY + 13} fontSize={9} fill={MUTED} textAnchor="middle">{format(t)}</text>)}
      <text x={x0} y={axisY + 25} fontSize={8.5} fill={LABEL}>{axis}</text>
    </svg>
    <Tooltip tip={tip} height={height}/>
  </div>
}

/** Shared geometry for the three time-series forms, so their axes line up card to card. */
const PLOT = { left: 46, right: 12, top: 14, bottom: 28, height: 196 }
const plotW = W - PLOT.left - PLOT.right
const plotH = PLOT.height - PLOT.top - PLOT.bottom
const baseY = PLOT.top + plotH
/** Tooltips sit above their anchor, so anchoring at the top of the plot would push them out of the
 *  card and under the page header. This is the highest a time-series tooltip may be anchored. */
const TIP_FLOOR = PLOT.top + 34

function xTicks(n: number): number[] {
  if (n <= 8) return [...Array(n).keys()]
  return [...new Set([0, Math.round((n - 1) / 4), Math.round((n - 1) / 2), Math.round((3 * (n - 1)) / 4), n - 1])]
}

function Frame({ ticks, format, days, labelY }: {
  ticks: number[]; format: (n: number) => string; days: string[]; labelY: string
}) {
  const domain = ticks[ticks.length - 1]
  return <>
    {ticks.map(t => {
      const y = baseY - (t / domain) * plotH
      return <g key={t}>
        <line x1={PLOT.left} x2={W - PLOT.right} y1={y} y2={y} stroke={t === 0 ? AXIS : GRID} strokeWidth={1}/>
        <text x={PLOT.left - 7} y={y + 3} fontSize={9} fill={MUTED} textAnchor="end">{format(t)}</text>
      </g>
    })}
    {xTicks(days.length).map(i => <text key={i} fontSize={9} fill={MUTED} textAnchor="middle"
      x={PLOT.left + ((i + 0.5) / days.length) * plotW} y={baseY + 14}>{dayLabel(days[i])}</text>)}
    <text x={PLOT.left} y={PLOT.height - 2} fontSize={8.5} fill={LABEL}>{labelY}</text>
  </>
}

/** Keyboard parity with hover: one tab stop for the whole plot, arrow keys walk the days. */
function useDayCursor(count: number, show: (i: number) => void, hide: () => void) {
  const [at, setAt] = useState(-1)
  return {
    tabIndex: 0,
    onKeyDown: (e: KeyboardEvent) => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
      if (!step) { if (e.key === 'Escape') { setAt(-1); hide() } return }
      e.preventDefault()
      const next = Math.min(count - 1, Math.max(0, (at < 0 ? (step > 0 ? -1 : count) : at) + step))
      setAt(next); show(next)
    },
    onBlur: () => { setAt(-1); hide() },
  }
}

/** Composition over time. Segments are separated by a 2-unit gap in the surface colour rather than
 *  a stroke, so nothing but data carries ink. */
export function StackedBars({ days, series, format, labelY }: {
  days: { day: string; parts: number[] }[]
  series: { label: string; color: string }[]
  format: (n: number) => string
  labelY: string
}) {
  const [tip, setTip] = useState<Tip>(null)
  const totals = days.map(d => d.parts.reduce((a, b) => a + b, 0))
  const { top: domain, ticks } = scale(Math.max(...totals))
  const band = plotW / days.length
  const barW = Math.min(22, Math.max(2, band * 0.68))
  const show = (i: number) => setTip({
    x: PLOT.left + (i + 0.5) * band, y: TIP_FLOOR,
    title: dayLabel(days[i].day) + ' · ' + format(totals[i]) + ' total',
    rows: series.map((s, k) => ({ color: s.color, label: s.label, value: format(days[i].parts[k]) })),
  })
  const keys = useDayCursor(days.length, show, () => setTip(null))
  const hover = tip ? Math.min(days.length - 1, Math.max(0, Math.floor((tip.x - PLOT.left) / band))) : -1

  return <div className="chart-wrap">
    <svg viewBox={`0 0 ${W} ${PLOT.height}`} preserveAspectRatio="xMinYMid meet" role="img" {...keys}
      aria-label={`Stacked bar chart over ${days.length} days: ${series.map(s => s.label).join(', ')}. Arrow keys read each day.`}
      onPointerLeave={() => setTip(null)}>
      <Frame ticks={ticks} format={format} days={days.map(d => d.day)} labelY={labelY}/>
      {hover >= 0 && <rect x={PLOT.left + hover * band} y={PLOT.top} width={band} height={plotH} fill={SERIES_MESSAGE} opacity={0.06}/>}
      {days.map((d, i) => {
        const x = PLOT.left + i * band + (band - barW) / 2
        let cum = 0
        return <g key={d.day}>
          {d.parts.map((v, k) => {
            if (v <= 0) return null
            const raw = (v / domain) * plotH
            const above = d.parts.slice(k + 1).some(p => p > 0)
            const y = baseY - cum - raw
            cum += raw
            return <path key={k} d={vbar(x, y + (above ? 2 : 0), barW, Math.max(raw - (above ? 2 : 0), 0.6), !above)} fill={series[k].color}/>
          })}
          <rect x={PLOT.left + i * band} y={PLOT.top} width={band} height={plotH} fill="transparent"
            onPointerMove={() => show(i)}/>
        </g>
      })}
    </svg>
    <Tooltip tip={tip} height={PLOT.height}/>
  </div>
}

/** One series over time: 2-unit line, a 10%-opacity wash beneath it, and a value only at the end. */
export function AreaTrend({ days, values, color, format, labelY, endLabel }: {
  days: string[]; values: number[]; color: string
  format: (n: number) => string; labelY: string; endLabel?: string
}) {
  const [tip, setTip] = useState<Tip>(null)
  const { top: domain, ticks } = scale(Math.max(...values))
  const x = (i: number) => PLOT.left + ((i + 0.5) / days.length) * plotW
  const y = (v: number) => baseY - (v / domain) * plotH
  const line = values.map((v, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(v)).join(' ')
  const last = values.length - 1
  const show = (i: number) => setTip({ x: x(i), y: Math.max(y(values[i]) - 10, TIP_FLOOR), title: dayLabel(days[i]), rows: [{ color, label: labelY, value: format(values[i]) }] })
  const keys = useDayCursor(days.length, show, () => setTip(null))
  const hover = tip ? Math.min(last, Math.max(0, Math.round(((tip.x - PLOT.left) / plotW) * days.length - 0.5))) : -1

  return <div className="chart-wrap">
    <svg viewBox={`0 0 ${W} ${PLOT.height}`} preserveAspectRatio="xMinYMid meet" role="img" {...keys}
      aria-label={`Line chart of ${labelY} over ${days.length} days. Arrow keys read each day.`}
      onPointerLeave={() => setTip(null)}>
      <Frame ticks={ticks} format={format} days={days} labelY={labelY}/>
      <path d={`${line} L${x(last)} ${baseY} L${x(0)} ${baseY}z`} fill={color} opacity={0.1}/>
      <path d={line} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"/>
      {hover >= 0 && <line x1={x(hover)} x2={x(hover)} y1={PLOT.top} y2={baseY} stroke={AXIS} strokeWidth={1}/>}
      {hover >= 0 && <circle cx={x(hover)} cy={y(values[hover])} r={4} fill={color} stroke={SURFACE} strokeWidth={2}/>}
      <circle cx={x(last)} cy={y(values[last])} r={4} fill={color} stroke={SURFACE} strokeWidth={2}/>
      {endLabel && <text x={Math.min(x(last) + 8, W - 4)} y={y(values[last]) - 8} fontSize={9.5} fill={INK} fontWeight={600} textAnchor="end">{endLabel}</text>}
      {days.map((d, i) => <rect key={d} x={PLOT.left + (i / days.length) * plotW} y={PLOT.top}
        width={plotW / days.length} height={plotH} fill="transparent" onPointerMove={() => show(i)}/>)}
    </svg>
    <Tooltip tip={tip} height={PLOT.height}/>
  </div>
}

/** Two or more series over time on ONE scale. The crosshair finds the day; the tooltip lists every
 *  series at it, so the pointer never has to land on a 2-unit line. */
export function MultiLine({ days, series, format, labelY }: {
  days: string[]; series: { label: string; color: string; values: number[] }[]
  format: (n: number) => string; labelY: string
}) {
  const [tip, setTip] = useState<Tip>(null)
  const { top: domain, ticks } = scale(Math.max(...series.flatMap(s => s.values)))
  const x = (i: number) => PLOT.left + ((i + 0.5) / days.length) * plotW
  const y = (v: number) => baseY - (v / domain) * plotH
  const show = (i: number) => setTip({
    x: x(i), y: TIP_FLOOR, title: dayLabel(days[i]),
    rows: series.map(s => ({ color: s.color, label: s.label, value: format(s.values[i]) })),
  })
  const keys = useDayCursor(days.length, show, () => setTip(null))
  const hover = tip ? Math.min(days.length - 1, Math.max(0, Math.round(((tip.x - PLOT.left) / plotW) * days.length - 0.5))) : -1

  return <div className="chart-wrap">
    <svg viewBox={`0 0 ${W} ${PLOT.height}`} preserveAspectRatio="xMinYMid meet" role="img" {...keys}
      aria-label={`Line chart over ${days.length} days: ${series.map(s => s.label).join(', ')}. Arrow keys read each day.`}
      onPointerLeave={() => setTip(null)}>
      <Frame ticks={ticks} format={format} days={days} labelY={labelY}/>
      {hover >= 0 && <line x1={x(hover)} x2={x(hover)} y1={PLOT.top} y2={baseY} stroke={AXIS} strokeWidth={1}/>}
      {series.map(s => <path key={s.label} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"
        d={s.values.map((v, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(v)).join(' ')}/>)}
      {hover >= 0 && series.map(s => <circle key={s.label} cx={x(hover)} cy={y(s.values[hover])} r={4} fill={s.color} stroke={SURFACE} strokeWidth={2}/>)}
      {series.map(s => <circle key={s.label + '-end'} cx={x(days.length - 1)} cy={y(s.values[days.length - 1])} r={4} fill={s.color} stroke={SURFACE} strokeWidth={2}/>)}
      {days.map((d, i) => <rect key={d} x={PLOT.left + (i / days.length) * plotW} y={PLOT.top}
        width={plotW / days.length} height={plotH} fill="transparent" onPointerMove={() => show(i)}/>)}
    </svg>
    <Tooltip tip={tip} height={PLOT.height}/>
  </div>
}
