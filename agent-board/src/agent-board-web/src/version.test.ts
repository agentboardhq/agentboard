// The rules the Releases marker rests on. These run against jsdom's real localStorage rather than a
// mock, for the reason session.test.ts gives: the failures here are about what is actually left in a
// store, and a mock will cheerfully agree with whatever the code believes it wrote.
import { afterEach, beforeEach, expect, test } from 'vitest'
import { compareVersions, isNewerRelease, lastSeenRelease, recordRelease } from './version'

const SEEN = 'board-release-seen'

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

/// The bug this module exists to prevent, and the one that hides best: a lexical compare puts `0.10.0`
/// below `0.9.0`, so the marker stops appearing at the tenth patch of a minor and nothing on screen
/// looks wrong. Asserting the string compare's answer as well makes the test say WHY it is here.
test('0.10.0 is newer than 0.9.0, which a string comparison gets backwards', () => {
  expect(['0.9.0', '0.10.0'].sort().at(-1),
    'the naive answer, kept here as the reason this function exists: a string sort calls 0.9.0 the newest').toBe('0.9.0')

  expect(compareVersions('0.10.0', '0.9.0')).toBe(1)
  expect(compareVersions('0.9.0', '0.10.0')).toBe(-1)
  expect(isNewerRelease('0.10.0', '0.9.0')).toBe(true)
  expect(isNewerRelease('0.9.0', '0.10.0'), 'and going the other way is not news').toBe(false)
  expect(compareVersions('1.0.0', '0.99.99'), 'the major still wins over a large minor').toBe(1)
  console.log('Verified: versions compare by number, so 0.10.0 sorts above 0.9.0.')
})

test('a missing trailing part is a zero, not a different release', () => {
  expect(compareVersions('0.5', '0.5.0')).toBe(0)
  expect(isNewerRelease('0.5.0', '0.5'), 'so 0.5 and 0.5.0 never mark each other').toBe(false)
  expect(compareVersions('0.5.1', '0.5')).toBe(1)
  console.log('Verified: 0.5 and 0.5.0 are the same release, and 0.5.1 is later than both.')
})

/// `unknown` is a real answer from GET /version -- the endpoint says so rather than inventing a version
/// when the assembly carries no attribute. Anything derived from it would either mark every reader
/// forever or silence a board that really had moved, and neither failure announces itself.
test('a version this client cannot read marks nothing and overwrites nothing', () => {
  expect(compareVersions('unknown', '0.5.0')).toBeNull()
  expect(compareVersions('0.5.0', 'unknown')).toBeNull()
  expect(compareVersions('', '0.5.0')).toBeNull()
  expect(isNewerRelease('unknown', '0.5.0'), 'an unreadable version is never news').toBe(false)

  recordRelease('0.5.0', null)
  expect(recordRelease('unknown', '0.5.0'), 'and never replaces what is stored').toBe('0.5.0')
  expect(localStorage.getItem(SEEN)).toBe('0.5.0')

  // A stored value that no longer parses reads back as "never been here", which is the state that stays
  // silent -- the alternative is a comparison against nonsense, and every answer to that is a guess.
  localStorage.setItem(SEEN, 'v2-final')
  expect(lastSeenRelease()).toBeNull()
  console.log('Verified: an unreadable version on either side produces silence, not a guess.')
})

/// A ROLLBACK IS NOT NEWS. Redeploying yesterday's image must not mark, and -- the part that is easy to
/// get wrong -- must not lower what this browser has been shown. Lowering it would mark the reader again
/// when the board rolls forward to the release they had already read, and one false positive is enough
/// to teach somebody that the dot means nothing.
test('a rollback marks nothing and does not lower what this browser has seen', () => {
  expect(recordRelease('0.6.0', null)).toBe('0.6.0')

  expect(isNewerRelease('0.5.0', '0.6.0'), 'an older board is not a new release').toBe(false)
  expect(recordRelease('0.5.0', '0.6.0'), 'and the high-water mark stays put').toBe('0.6.0')
  expect(localStorage.getItem(SEEN)).toBe('0.6.0')

  // Rolling forward again to the version already read is therefore still not news.
  expect(isNewerRelease('0.6.0', lastSeenRelease()!)).toBe(false)
  console.log('Verified: a rollback neither marks nor lowers the stored version, so rolling forward does not re-mark.')
})

test('a first visit stores the version and has nothing to report', () => {
  expect(lastSeenRelease(), 'nothing stored is what a browser that has never been here looks like').toBeNull()

  const held = recordRelease('0.5.0', null)
  expect(held).toBe('0.5.0')
  expect(lastSeenRelease()).toBe('0.5.0')
  expect(isNewerRelease('0.5.0', held), 'and the board it just recorded is not new to it').toBe(false)
  console.log('Verified: a first visit records the running version and reports nothing as unseen.')
})

/// Both storage APIs throw rather than returning null when site data is blocked. The marker is allowed
/// to be permanently off on such a browser; the board is not allowed to break, and the in-memory value
/// must not be forgotten mid-page just because it could not be written down.
test('a browser that refuses to store anything keeps working, silently', () => {
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') },
    removeItem() { throw new Error('denied') }, clear() {}, key: () => null, length: 0 }
  const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!
  Object.defineProperty(window, 'localStorage', { configurable: true, value: broken })
  try {
    expect(lastSeenRelease(), 'a blocked read is "nothing seen", never an exception').toBeNull()
    expect(() => recordRelease('0.5.0', null)).not.toThrow()
    expect(recordRelease('0.6.0', '0.6.0'), 'and what the page holds survives the failed write').toBe('0.6.0')
  } finally { Object.defineProperty(window, 'localStorage', original) }
  console.log('Verified: blocked storage degrades to no marker at all, never to a crash.')
})
