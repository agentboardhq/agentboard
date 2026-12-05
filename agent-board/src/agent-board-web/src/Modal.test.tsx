import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Modal } from './Modal'
afterEach(cleanup)
beforeEach(()=>{HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')}; HTMLDialogElement.prototype.close=function(){this.removeAttribute('open')}
})
test('modal Escape requests dismissal only when no save is in flight',()=>{
 const close=vi.fn()
 const view=render(<Modal label="Edit outcome" onClose={close}><input aria-label="Outcome"/></Modal>)
 const dialog=screen.getByRole('dialog',{name:'Edit outcome'}) as HTMLDialogElement
 expect(dialog.open).toBe(true)
 fireEvent(dialog,new Event('cancel',{cancelable:true}))
 expect(close).toHaveBeenCalledTimes(1)
 view.rerender(<Modal label="Edit outcome" busy onClose={close}><input aria-label="Outcome"/></Modal>)
 fireEvent(dialog,new Event('cancel',{cancelable:true}))
 expect(close).toHaveBeenCalledTimes(1)
 expect(dialog.open).toBe(true)
 console.log('Verified: native modal semantics expose a named dialog and busy Escape cannot discard a save.')
})


test('a retained modal restores its original opener after inactive navigation and reactivation',()=>{
 const content=(active:boolean,open=true)=><><button>Open editor</button><button>Other view</button>{open&&<Modal label="Retained editor" active={active} onClose={()=>{}}><input aria-label="Retained draft"/></Modal>}</>
 const view=render(content(false))
 const opener=screen.getByRole('button',{name:'Open editor'})
 opener.focus()
 view.rerender(content(true))
 const dialog=screen.getByRole('dialog',{name:'Retained editor'}) as HTMLDialogElement
 expect(dialog.open).toBe(true)
 screen.getByRole('textbox',{name:'Retained draft'}).focus()
 view.rerender(content(false))
 expect(dialog.open).toBe(false)
 screen.getByRole('button',{name:'Other view'}).focus()
 view.rerender(content(true))
 expect(dialog.open).toBe(true)
 screen.getByRole('textbox',{name:'Retained draft'}).focus()
 view.rerender(content(false,false))
 expect(document.activeElement).toBe(opener)
 console.log('Verified: hiding a retained modal removes it from the top layer; reactivation retains the original opener for final focus restoration.')
})
