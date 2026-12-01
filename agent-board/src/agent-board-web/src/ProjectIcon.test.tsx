import { render } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { ProjectIcon } from './ProjectIcon'

test('a project identity is repeatable and distinguishes IDs sharing their first letter', () => {
  const draw = (id: string) => renderToStaticMarkup(<ProjectIcon projectId={id}/>)
  expect(draw('demo-project')).toBe(draw('demo-project'))
  expect(draw('demo-project')).not.toBe(draw('demo-workspace'))
  console.log('Verified: project IDs, including shared initials, have stable distinct drawings.')
})

test('project decoration adds no accessible name and the aggregate has no invented project identity', () => {
  const { container, rerender } = render(<ProjectIcon projectId="agentboard"/>)
  expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
  expect(container.querySelector('title')).toBeNull()
  expect(container.querySelector('img')).toBeNull()
  const project = container.innerHTML
  rerender(<ProjectIcon/>)
  expect(container.innerHTML).not.toBe(project)
  expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
  console.log('Verified: project icons are decorative local SVGs; the aggregate remains distinct.')
})

test('project IDs receive different saturated color families instead of one shared pastel palette', () => {
  const colors = (id: string) => {
    const { container, unmount } = render(<ProjectIcon projectId={id}/>)
    const fills = Array.from(container.querySelectorAll('[fill]'))
      .map(node => node.getAttribute('fill')).filter(fill => fill?.startsWith('hsl(')).sort()
    unmount()
    return fills
  }
  expect(colors('demo-project').length).toBeGreaterThan(0)
  expect(colors('demo-project')).toEqual(colors('demo-project'))
  expect(colors('demo-project')).not.toEqual(colors('demo-workspace'))
  console.log('Verified: project color families vary by stable ID and remain repeatable.')
})
