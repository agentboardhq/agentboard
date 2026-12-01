import { expect, test } from 'vitest'
import { workerEventSummary } from './workereventsummary'

test('commands display only command and aggregated output in order, preserving whitespace', () => {
  const raw = JSON.stringify({
    aggregatedOutput: '  result\n', command: ' echo hello ', text: 'ignored',
    metadata: { token: 'sensitive' }, nested: { command: 'ignored' },
  })
  expect(workerEventSummary('commandExecution', raw)).toBe(' echo hello \n  result\n')
  console.log('Verified: command summaries select only the two allowed strings in order.')
})

test('agent messages display only string text and never promote other fields', () => {
  const raw = JSON.stringify({ text: 'hello', command: 'ignored', token: 'sensitive' })
  expect(workerEventSummary('agentMessage', raw)).toBe('hello')
  for (const text of [null, 42, false, {}, ['nested']]) {
    const invalid = JSON.stringify({ text, message: 'ignored', nested: { text: 'ignored' } })
    expect(workerEventSummary('agentMessage', invalid)).toBe(invalid)
  }
  console.log('Verified: agent messages select string text only, otherwise preserving raw evidence.')
})

test('command summaries ignore non-string fields while retaining usable strings', () => {
  for (const invalid of [null, 42, false, {}, ['nested']]) {
    expect(workerEventSummary('commandExecution', JSON.stringify({ command: invalid, aggregatedOutput: 'out' }))).toBe('out')
    expect(workerEventSummary('commandExecution', JSON.stringify({ command: 'cmd', aggregatedOutput: invalid }))).toBe('cmd')
  }
  console.log('Verified: non-string command fields are never coerced or traversed.')
})

test('malformed JSON, arrays, null and primitives preserve original text', () => {
  for (const raw of ['', 'plain text', '{broken', 'null', '[]', '[{"text":"nested"}]', '"text"', '42', 'true']) {
    for (const kind of ['commandExecution', 'agentMessage']) {
      expect(workerEventSummary(kind, raw)).toBe(raw)
    }
  }
  console.log('Verified: malformed and non-object inputs preserve original text.')
})

test('unknown and case-mismatched kinds preserve the original envelope', () => {
  const raw = '{"command":"cmd","aggregatedOutput":"out","text":"hello"}'
  for (const kind of ['', 'unknown', 'CommandExecution', 'agentmessage', ' agentMessage', '__proto__']) {
    expect(workerEventSummary(kind, raw)).toBe(raw)
  }
  console.log('Verified: only exact recognized kinds extract fields.')
})

test('missing and blank recognized fields preserve evidence without erasing useful sibling text', () => {
  for (const raw of ['{}', '{"other":"evidence"}', '{"command":"","aggregatedOutput":" \\n\\t","text":" "}']) {
    for (const kind of ['commandExecution', 'agentMessage']) {
      expect(workerEventSummary(kind, raw)).toBe(raw)
    }
  }
  expect(workerEventSummary('commandExecution', '{"command":" ","aggregatedOutput":"out"}')).toBe('out')
  expect(workerEventSummary('commandExecution', '{"command":"cmd","aggregatedOutput":""}')).toBe('cmd')
  console.log('Verified: blank envelopes preserve evidence and blank siblings do not hide useful text.')
})

test('every extraction and fallback path stays within 4000 characters with explicit truncation', () => {
  const long = 'x'.repeat(4001)
  const suffix = '\n[truncated]'
  const expected = 'x'.repeat(4000 - suffix.length) + suffix
  expect(workerEventSummary('agentMessage', JSON.stringify({ text: long }))).toBe(expected)
  expect(workerEventSummary('commandExecution', JSON.stringify({ command: long }))).toBe(expected)
  for (const kind of ['unknown', 'commandExecution', 'agentMessage']) {
    expect(workerEventSummary(kind, long)).toBe(expected)
    const envelope = JSON.stringify({ other: long })
    const result = workerEventSummary(kind, envelope)
    expect(result).toBe(envelope.slice(0, 4000 - suffix.length) + suffix)
    expect(result.length).toBe(4000)
    expect(workerEventSummary(kind, 'x'.repeat(4000))).toBe('x'.repeat(4000))
  }
  const joined = workerEventSummary('commandExecution', JSON.stringify({ command: 'x'.repeat(2000), aggregatedOutput: 'y'.repeat(2000) }))
  expect(joined).toBe(('x'.repeat(2000) + '\n' + 'y'.repeat(2000)).slice(0, 4000 - suffix.length) + suffix)
  console.log('Verified: extraction, joined fields and raw fallbacks respect the inclusive 4000-character limit.')
})

test('HTML and entities remain literal text without interpretation', () => {
  const html = '<script>throw new Error("executed")</script><b>&amp; &#60;</b>'
  expect(workerEventSummary('agentMessage', JSON.stringify({ text: html }))).toBe(html)
  expect(workerEventSummary('commandExecution', JSON.stringify({ aggregatedOutput: html }))).toBe(html)
  expect(workerEventSummary('unknown', html)).toBe(html)
  console.log('Verified: HTML markup and entities are returned as literal strings.')
})
