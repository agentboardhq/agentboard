// Where the workspace token is kept. These tests run against jsdom's real localStorage and
// sessionStorage rather than mocks, because the failure being guarded is a token left behind in a
// store nobody looked in -- and a mock would happily agree that it was removed.
import { afterEach, beforeEach, expect, test } from 'vitest'
import { isRemembered, signIn, signOut, storedToken } from './session'

const TOKEN = 'board-token'
const secret = 'f'.repeat(64)

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })
afterEach(() => { localStorage.clear(); sessionStorage.clear() })

/// Closing the tab is what sessionStorage models, and the default has to survive that check: the
/// token is the workspace admin credential, so somebody who never reads the checkbox must get the
/// choice that does not outlive the tab.
test('by default the token does not outlive the tab', () => {
  signIn(secret, false)
  expect(sessionStorage.getItem(TOKEN)).toBe(secret)
  expect(localStorage.getItem(TOKEN)).toBeNull()

  sessionStorage.clear()                                  // a new tab starts here
  expect(storedToken()).toBe('')
  expect(isRemembered()).toBe(false)
  console.log('Verified: an unremembered token is gone once the tab is.')
})

test('remembering survives the tab, and says so on the way back', () => {
  signIn(secret, true)
  expect(localStorage.getItem(TOKEN)).toBe(secret)
  expect(sessionStorage.getItem(TOKEN)).toBeNull()

  sessionStorage.clear()
  expect(storedToken()).toBe(secret)
  expect(isRemembered()).toBe(true)                       // so the checkbox comes back ticked
  console.log('Verified: a remembered token survives a new tab and reports that it was remembered.')
})

/// The bug this module exists to make impossible. A sign-out that consults the current preference
/// clears the store it believes was used; the moment the preference and the stored copy disagree, a
/// token stays on disk and the user has no way to find out.
test('signing out clears both stores, whichever one was used', () => {
  for (const remember of [true, false]) {
    signIn(secret, remember)
    signOut()
    expect(localStorage.getItem(TOKEN), `remember=${remember}`).toBeNull()
    expect(sessionStorage.getItem(TOKEN), `remember=${remember}`).toBeNull()
    expect(storedToken()).toBe('')
  }

  // Even a token put there by something other than signIn -- an older build wrote straight to
  // sessionStorage -- has to go, or upgrading the client would strand one.
  localStorage.setItem(TOKEN, secret)
  sessionStorage.setItem(TOKEN, secret)
  signOut()
  expect(storedToken()).toBe('')
  console.log('Verified: sign-out empties both stores, including copies it did not write.')
})

test('changing your mind leaves no copy behind', () => {
  signIn(secret, true)
  signIn(secret, false)
  expect(localStorage.getItem(TOKEN), 'the remembered copy must not survive unticking').toBeNull()
  expect(sessionStorage.getItem(TOKEN)).toBe(secret)

  signIn(secret, true)
  expect(sessionStorage.getItem(TOKEN), 'and the session copy must not survive ticking').toBeNull()
  expect(localStorage.getItem(TOKEN)).toBe(secret)
  console.log('Verified: exactly one store holds the token, across every change of mind.')
})

/// Both APIs throw rather than returning null when site data is blocked. Signing in must still work
/// for the current page -- the caller holds the token in memory -- and a reader must get "" instead
/// of an exception that would blank the whole app.
test('a browser that refuses to store anything still signs in', () => {
  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') },
    removeItem() { throw new Error('denied') }, clear() {}, key: () => null, length: 0 }
  const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!
  Object.defineProperty(window, 'localStorage', { configurable: true, value: broken })
  try {
    expect(() => signIn(secret, true)).not.toThrow()
    expect(storedToken()).toBe('')
    expect(isRemembered()).toBe(false)
    expect(() => signOut()).not.toThrow()
  } finally { Object.defineProperty(window, 'localStorage', original) }
  console.log('Verified: blocked storage degrades to a session that ends with the page, never to a crash.')
})
