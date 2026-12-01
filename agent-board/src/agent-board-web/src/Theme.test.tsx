import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ThemePicker, ThemeProvider } from './Theme'

let matches = false
let listeners: Set<() => void>
beforeEach(() => {
  localStorage.clear(); matches = false; listeners = new Set()
  vi.stubGlobal('matchMedia', vi.fn(() => ({ get matches() { return matches }, addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) })))
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete document.documentElement.dataset.theme })
const mount = () => render(<ThemeProvider><ThemePicker/></ThemeProvider>)
function system(dark: boolean) { act(() => { matches = dark; listeners.forEach(fn => fn()) }) }
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Color theme' }), { target: { value } })

test('system is the default and follows OS changes without storing an override', () => {
  matches = true; mount()
  expect(document.documentElement.dataset.theme).toBe('dark')
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('system')
  system(false); expect(document.documentElement.dataset.theme).toBe('light')
  expect(localStorage.getItem('board-theme')).toBeNull()
  console.log('Verified: the default theme follows current and changing OS preference.')
})
test('manual selection survives remount, ignores OS changes and can return to system', () => {
  const view = mount(); choose('dark'); system(false)
  expect(document.documentElement.dataset.theme).toBe('dark')
  expect(localStorage.getItem('board-theme')).toBe('dark')
  view.unmount(); mount(); expect(document.documentElement.dataset.theme).toBe('dark')
  choose('system'); expect(document.documentElement.dataset.theme).toBe('light')
  expect(localStorage.getItem('board-theme')).toBeNull()
  system(true); expect(document.documentElement.dataset.theme).toBe('dark')
  console.log('Verified: explicit preferences persist, override the OS and are removable.')
})
test('blocked storage keeps theme selection usable for the current page', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked') })
  mount(); choose('dark'); expect(document.documentElement.dataset.theme).toBe('dark')
  choose('system'); expect(document.documentElement.dataset.theme).toBe('light')
  console.log('Verified: unavailable storage does not break appearance controls.')
})
test('other-tab theme changes are applied and system listeners are removed on unmount', () => {
  const view = mount()
  localStorage.setItem('board-theme', 'dark')
  act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'board-theme' })))
  expect(document.documentElement.dataset.theme).toBe('dark')
  view.unmount(); expect(listeners.size).toBe(0)
  console.log('Verified: cross-tab choices synchronize and unmounted providers release listeners.')
})
