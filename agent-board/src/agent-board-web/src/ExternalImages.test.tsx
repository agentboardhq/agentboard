import { afterEach, expect, test } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ExternalImagesProvider, ExternalImagesSetting, MarkdownImage } from './ExternalImages'
import { Markdown } from './markdown'
afterEach(() => { cleanup(); localStorage.clear() })
const session = {}
const doc = (scope = 'a', auth: unknown = session, text = '![sample](https://example.invalid/pixel)') => <ExternalImagesProvider identity="human:a" session={auth}><ExternalImagesSetting/><Markdown text={text} imageScope={scope} link={() => ({ href: '', open: () => {} })}/></ExternalImagesProvider>
test('external images have no fetchable element until consent and unchanged polling preserves that consent', () => {
 const { container, rerender } = render(doc())
 expect(container.querySelector('img,link[rel="preload"]')).toBeNull()
 fireEvent.click(screen.getByText('Load image'))
 const img = screen.getByRole('img')
 expect(img.getAttribute('referrerpolicy')).toBe('no-referrer')
 rerender(doc())
 expect(screen.getByRole('img')).toBe(img)
 expect(localStorage.length).toBe(0)
 rerender(doc('b'))
 expect(container.querySelector('img')).toBeNull()
 rerender(doc('a'))
 expect(container.querySelector('img')).toBeNull()
 fireEvent.click(screen.getByText('Load image'))
 rerender(doc('a', {}))
 expect(container.querySelector('img')).toBeNull()
 console.log('Verified: blocked DOM before click, no preference write, stable polling and scoped document/session consent.')
})
test('automatic loading is explicit, identity scoped, persistent and reversible', () => {
 const { container, rerender } = render(doc())
 fireEvent.click(screen.getByRole('checkbox'))
 expect(screen.getByRole('img')).toBeTruthy()
 expect(localStorage.getItem('board-external-images:human:a')).toBe('allow')
 fireEvent.click(screen.getByRole('checkbox'))
 expect(container.querySelector('img')).toBeNull()
 fireEvent.click(screen.getByRole('checkbox'))
 rerender(<ExternalImagesProvider identity="human:b" session={{}}><ExternalImagesSetting/><MarkdownImage scope="a" src="https://example.invalid/pixel"/></ExternalImagesProvider>)
 expect(container.querySelector('img')).toBeNull()
 expect(screen.getByRole('checkbox').getAttribute('checked')).toBeNull()
 console.log('Verified: preference is opt-in, saved per identity and disabling removes automatic images.')
})
test('protocol relative images are blocked, unsafe schemes rejected, failed images offer retry', () => {
 const { container, rerender } = render(doc('a', session, '![sample](//example.invalid/pixel)'))
 expect(container.querySelector('img')).toBeNull()
 fireEvent.click(screen.getByText('Load image'))
 fireEvent.error(screen.getByRole('img'))
 fireEvent.click(screen.getByText('Retry image'))
 expect(screen.getByRole('img')).toBeTruthy()
 rerender(<MarkdownImage src="javascript:alert(1)" scope="a"/>)
 expect(container.querySelector('img')).toBeNull()
 console.log('Verified: protocol-relative policy, inert unsafe schemes and explicit retry.')
})
