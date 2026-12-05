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
