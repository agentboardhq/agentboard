import { expect, test } from 'vitest'
import { workerActivityLabel } from './workerActivityLabels'

const supportedKinds = [
  ['agentMessage', 'Assistant message'],
  ['commandExecution', 'Command'],
  ['mcpToolCall', 'MCP tool'],
  ['dynamicToolCall', 'Tool'],
  ['fileChange', 'File change'],
  ['webSearch', 'Web search'],
  ['status', 'Status'],
] as const

test.each(supportedKinds)('%s displays the human label %s', (kind, label) => {
  expect(workerActivityLabel(kind)).toBe(label)
  console.log(`Verified: ${kind} displays ${label}.`)
})

test('unknown, empty and whitespace kinds display only the fallback label', () => {
  for (const kind of ['', ' ', '\n\t', 'unknownEvent', 'constructor', '__proto__', 'toString',
    '<script>arbitrary content</script>', '{"kind":"status"}', ' status', 'status ']) {
    expect(workerActivityLabel(kind)).toBe('Other activity')
  }
  console.log('Verified: unknown, empty and whitespace kinds display Other activity.')
})

test('supported kinds are matched case sensitively', () => {
  for (const [kind] of supportedKinds) {
    expect(workerActivityLabel(kind.toUpperCase())).toBe('Other activity')
    expect(workerActivityLabel(kind[0].toUpperCase() + kind.slice(1))).toBe('Other activity')
    if (kind !== kind.toLowerCase()) {
      expect(workerActivityLabel(kind.toLowerCase())).toBe('Other activity')
    }
  }
  console.log('Verified: case variants of every supported kind display Other activity.')
})
