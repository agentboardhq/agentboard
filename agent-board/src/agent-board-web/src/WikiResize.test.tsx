import {cleanup,fireEvent,render,screen} from '@testing-library/react'
import {afterEach,beforeEach,expect,test} from 'vitest'
import {WikiResize} from './WikiResize'
beforeEach(()=>localStorage.clear())
afterEach(cleanup)
test('keyboard resizing is bounded, persisted and resettable',()=>{
 const view=render(<div><WikiResize/></div>),divider=screen.getByRole('separator')
 fireEvent.keyDown(divider,{key:'ArrowRight'});expect(divider.getAttribute('aria-valuenow')).toBe('280')
 expect(localStorage.getItem('agentboard-wiki-index-width')).toBe('280')
 fireEvent.keyDown(divider,{key:'Home'});fireEvent.keyDown(divider,{key:'ArrowLeft'});expect(divider.getAttribute('aria-valuenow')).toBe('180')
 fireEvent.keyDown(divider,{key:'End'});expect(divider.getAttribute('aria-valuenow')).toBe('600')
 fireEvent.doubleClick(divider);expect(divider.getAttribute('aria-valuenow')).toBe('260')
 view.unmount();render(<div><WikiResize/></div>);expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('260')
 console.log('Verified: wiki resizing supports keyboard bounds, saved browser width, and reset.')
})
test('dragging the divider changes width and stops after pointer release',()=>{
 window.PointerEvent=MouseEvent as typeof PointerEvent
 HTMLElement.prototype.setPointerCapture=()=>{}
 HTMLElement.prototype.hasPointerCapture=()=>false
 render(<div><WikiResize/></div>);const divider=screen.getByRole('separator')
 fireEvent.pointerDown(divider,{button:0,clientX:260});fireEvent.pointerMove(divider,{clientX:380})
 expect(divider.getAttribute('aria-valuenow')).toBe('380')
 fireEvent.pointerUp(divider);fireEvent.pointerMove(divider,{clientX:500})
 expect(divider.getAttribute('aria-valuenow')).toBe('380')
 console.log('Verified: drag resizes the wiki index and releasing stops resizing.')
})
