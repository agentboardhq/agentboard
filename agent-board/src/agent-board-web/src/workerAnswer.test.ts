import { expect, test } from 'vitest'
import { workerAnswer } from './workerAnswer'

test('ordinary text and invalid JSON remain byte-for-byte unchanged', () => {
  for (const answer of ['', '  Plain answer\n', '**Done** — Grüße', '{"outcome":', '```json\n{"outcome":"complete","question":"Done"}\n```']) {
    expect(workerAnswer(answer)).toBe(answer)
  }
  console.log('Verified: plain text, Markdown and invalid JSON remain unchanged.')
})

test('only recognized outcomes unwrap the question while preserving its formatting', () => {
  for (const outcome of ['complete', 'needs_input', 'blocked', 'continue', 'clarification', 'permission', 'stop', 'failed', 'uncertain']) {
    const question = '  **Readable answer**\n\nGrüße!  '
    expect(workerAnswer(JSON.stringify({ outcome, question }))).toBe(question)
  }
  console.log('Verified: recognized runtime and legacy outcomes return the exact question text.')
})

test('unrelated JSON and malformed envelopes remain unchanged', () => {
  for (const value of [null, true, 42, 'answer', [], [{ outcome: 'complete', question: 'Nested' }], {},
    { question: 'Missing outcome' }, { outcome: 'complete' },
    ...['unknown', 'COMPLETE', '', null, 1, ['complete']].map(outcome => ({ outcome, question: 'Unknown outcome' })),
    ...[null, 1, false, [], { text: 'Nested' }].map(question => ({ outcome: 'complete', question })),
    { result: { outcome: 'complete', question: 'Nested' } },
  ]) {
    const answer = `  ${JSON.stringify(value)}\n`
    expect(workerAnswer(answer)).toBe(answer)
  }
  console.log('Verified: unrelated JSON, nested envelopes, unknown outcomes and nonstring questions remain unchanged.')
})

test('empty or whitespace-only questions preserve the original content', () => {
  for (const outcome of ['complete', 'needs_input', 'blocked', 'continue', 'clarification', 'permission', 'stop', 'failed', 'uncertain']) {
    for (const question of ['', ' \n\t ']) {
      const answer = JSON.stringify({ outcome, question, detail: 'Other content' })
      expect(workerAnswer(answer)).toBe(answer)
    }
  }
  console.log('Verified: blank questions do not silently hide other content.')
})

test('recognized envelopes expose only question and never append hidden fields or recursively unwrap it', () => {
  for (const outcome of ['complete', 'needs_input', 'blocked', 'continue', 'clarification', 'permission', 'stop', 'failed', 'uncertain']) {
    for (const question of ['Visible answer', '{"outcome":"complete","question":"Inner answer","reasoning":"Inner data"}']) {
      const answer = JSON.stringify({ outcome, question, reasoning: 'Private reasoning', prompt: 'Private prompt',
        metadata: { text: 'Private metadata' }, unknown: 'Private unknown field', answer: 'Alternate answer' })
      expect(workerAnswer(answer)).toBe(question)
    }
  }
  console.log('Verified: recognized envelopes return only question, without extra fields or recursive interpretation.')
})
