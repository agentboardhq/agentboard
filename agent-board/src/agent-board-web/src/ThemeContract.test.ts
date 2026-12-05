import { expect, test } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

// Read source bytes because Vitest intentionally stubs stylesheet imports in its DOM environment.
const directory = resolve(process.cwd(), 'src')
const theme = readFileSync(resolve(directory, 'Theme.css'), 'utf8')
const styles = readdirSync(directory, { recursive: true }).filter(name => String(name).endsWith('.css')).map(name => readFileSync(resolve(directory, String(name)), 'utf8'))
const declarations = (body: string) => new Map([...body.matchAll(/(--board-[\w-]+)\s*:\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]))
const light = declarations(theme.match(/:root\s*\{([^}]+)\}/)![1])
const dark = declarations(theme.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)![1])

test('every board colour used by a component resolves in both themes without relying on a fallback', () => {
  const used = new Set(styles.flatMap(css => [...css.matchAll(/var\((--board-[\w-]+)/g)].map(match => match[1])))
  expect(used.size).toBeGreaterThan(10)
  for (const token of used) {
    expect(light.has(token), `Light theme must define ${token}`).toBe(true)
    expect(dark.has(token), `Dark theme must define ${token}`).toBe(true)
  }
  console.log('Verified: every component board colour resolves in light and dark themes, including declarations without fallbacks.')
})

function luminance(hex: string) {
  const rgb = hex.replace('#', '').match(/../g)!.map(value => {
    const channel = parseInt(value, 16) / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
  })
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722
}
function contrast(a: string, b: string) {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (values[0] + .05) / (values[1] + .05)
}

test('shared text and status palettes retain readable contrast on their paired surfaces', () => {
  for (const palette of [light, dark]) {
    for (const text of ['text', 'muted', 'accent']) {
      for (const background of ['surface', 'surface-alt', 'accent-soft']) {
        expect(contrast(palette.get('--board-' + text)!, palette.get('--board-' + background)!), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5)
      }
    }
    for (const status of ['success', 'warning', 'danger', 'purple']) {
      expect(contrast(palette.get('--board-' + status)!, palette.get('--board-' + status + '-soft')!), status).toBeGreaterThanOrEqual(4.5)
    }
  }
  const sidebar = declarations(theme.match(/:root:not\(\[data-theme="dark"\]\) \.sidebar\s*\{([^}]+)\}/)![1])
  expect(contrast(sidebar.get('--board-muted')!, sidebar.get('--board-surface')!)).toBeGreaterThanOrEqual(4.5)
  console.log('Verified: shared normal text/status pairs and light-mode dark-sidebar text meet 4.5:1 contrast; rendered states are checked separately.')
})
