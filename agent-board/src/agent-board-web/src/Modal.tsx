import { useEffect, useRef, type ReactNode, type KeyboardEvent } from 'react'

/** Native modal focus containment keeps keyboard navigation out of the underlying workspace. */
export function Modal({label,busy=false,active=true,className='',onClose,children}:{label:string;className?:string;active?:boolean;busy?:boolean;onClose:()=>void;children:ReactNode}) {
 const dialog=useRef<HTMLDialogElement>(null),opener=useRef<HTMLElement|null>(null)
 useEffect(()=>{
  const node=dialog.current!
  // A retained draft may be hidden by browser navigation; its top-layer dialog must not keep the new view inert.
  if(!active)return
  // Reactivating a retained editor is not a new opening: body or another view would lose its return target.
  if(!opener.current?.isConnected){
   const previous=document.activeElement
   if(previous instanceof HTMLElement&&!node.contains(previous))opener.current=previous
  }
  node.showModal()
  return ()=>{node.close();if(opener.current?.isConnected)opener.current.focus()}
 },[active])
 function containTab(event:KeyboardEvent<HTMLDialogElement>){
  if(event.key!=='Tab')return
  const controls=[...event.currentTarget.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],[tabindex]')].filter(node=>node.tabIndex>=0&&!node.matches(':disabled')&&node.getClientRects().length>0)
  const first=controls[0],last=controls.at(-1)
  if(!first){event.preventDefault();return}
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last!.focus()}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}
 }
 return <dialog ref={dialog} className={'modal editor-dialog '+className} aria-label={label} aria-busy={busy} onKeyDown={containTab}
  onCancel={event=>{event.preventDefault();if(!busy)onClose()}}><fieldset disabled={busy}>{children}</fieldset></dialog>
}
