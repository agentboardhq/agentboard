import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { useDismissDetails } from './useDismiss'

afterEach(cleanup)
function ConditionalMenu({ visible }: { visible: boolean }) {
  const ref = useDismissDetails()
  return visible ? <details ref={ref} open><summary>Conditional menu</summary></details> : null
}

test('menus mounted after permissions load receive dismissal listeners', () => {
  const { container, rerender } = render(<ConditionalMenu visible={false}/>)
  rerender(<ConditionalMenu visible/>)
  const menu = container.querySelector('details')!
  fireEvent.pointerDown(document.body)
  expect(menu.open).toBe(false)
  console.log('Verified: delayed menu mounting receives outside dismissal.')
})

function Menu() {
  const ref = useDismissDetails()
  return <><details ref={ref}><summary>Menu</summary><button>Inside</button>
    <input aria-label="Nested control" onKeyDown={e => { if (e.key === 'Escape') e.preventDefault() }}/>
  </details><button>Outside</button></>
}

test('outside pointers dismiss without stealing focus or cancelling activation; inside pointers preserve the menu', () => {
  const { container } = render(<Menu/>)
  const menu = container.querySelector('details')!
  fireEvent.click(screen.getByText('Menu'))
  expect(menu.open).toBe(true)
  fireEvent.pointerDown(screen.getByText('Inside'))
  expect(menu.open).toBe(true)
  const outside = screen.getByText('Outside')
  outside.focus()
  expect(fireEvent.pointerDown(outside)).toBe(true)
  expect(menu.open).toBe(false)
  expect(document.activeElement).toBe(outside)
  console.log('Verified: inside interaction is preserved and outside dismissal does not steal focus or activation.')
})

test('Escape restores summary focus only for the owning menu and respects nested controls', () => {
  const { container } = render(<Menu/>)
  const menu = container.querySelector('details')!
  menu.open = true
  fireEvent.keyDown(screen.getByText('Outside'), { key: 'Escape' })
  expect(menu.open).toBe(true)
  const nested = screen.getByLabelText('Nested control')
  nested.focus()
  fireEvent.keyDown(nested, { key: 'Escape' })
  expect(menu.open).toBe(true)
  const inside = screen.getByText('Inside')
  inside.focus()
  fireEvent.keyDown(inside, { key: 'Tab' })
  expect(menu.open).toBe(true)
  fireEvent.keyDown(inside, { key: 'Escape' })
  expect(menu.open).toBe(false)
  expect(document.activeElement).toBe(screen.getByText('Menu'))
  console.log('Verified: scoped Escape restores focus and leaves native keys and consumed Escape alone.')
})

test('unmount removes dismissal listeners from detached menus', () => {
  const { container, unmount } = render(<Menu/>)
  const menu = container.querySelector('details')!
  menu.open = true
  unmount()
  fireEvent.pointerDown(document.body)
  expect(menu.open).toBe(true)
  console.log('Verified: unmounted menus retain no outside-pointer listener.')
})
