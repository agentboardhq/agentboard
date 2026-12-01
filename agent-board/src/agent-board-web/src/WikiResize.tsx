import {useEffect,useRef,useState} from 'react'
import './WikiResize.css'
const KEY='agentboard-wiki-index-width'
const MIN=180, DEFAULT=260
export function WikiResize(){
  const ref=useRef<HTMLDivElement>(null)
  const drag=useRef<{x:number;width:number;pointer:number}|null>(null)
  const [max,setMax]=useState(600)
  const [width,setWidth]=useState(()=>{try{const n=Number(localStorage.getItem(KEY));return Number.isFinite(n)&&n>=MIN?Math.min(600,n):DEFAULT}catch{return DEFAULT}})
  const actual=Math.max(MIN,Math.min(max,width))
  useEffect(()=>{
    const parent=ref.current?.parentElement
    if(!parent)return
    const measure=()=>{const size=parent.getBoundingClientRect().width;if(size)setMax(Math.max(MIN,Math.min(600,size-320)))}
    measure()
    if(typeof ResizeObserver==='undefined')return
    const observer=new ResizeObserver(measure);observer.observe(parent);return()=>observer.disconnect()
  },[])
  useEffect(()=>{
    const parent=ref.current?.parentElement
    parent?.style.setProperty('--wiki-index-width',actual+'px')
    try{localStorage.setItem(KEY,String(width))}catch{/* A blocked preference store must not disable resizing. */}
  },[actual,width])
  function resize(value:number){setWidth(Math.round(Math.max(MIN,Math.min(max,value))))}
  return <div ref={ref} className="wiki-resize" role="separator" tabIndex={0} aria-label="Resize wiki index" aria-orientation="vertical" aria-valuemin={MIN} aria-valuemax={max} aria-valuenow={actual}
    title="Drag to resize. Arrow keys resize; double-click resets."
    onDoubleClick={()=>resize(DEFAULT)}
    onKeyDown={e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();resize(e.key==='Home'?MIN:e.key==='End'?max:actual+(e.key==='ArrowLeft'?-20:20))}}
    onPointerDown={e=>{if(e.button!==0)return;e.preventDefault();e.currentTarget.focus();e.currentTarget.setPointerCapture(e.pointerId);drag.current={x:e.clientX,width:actual,pointer:e.pointerId}}}
    onPointerMove={e=>{const start=drag.current;if(start&&start.pointer===e.pointerId)resize(start.width+e.clientX-start.x)}}
    onPointerUp={e=>{drag.current=null;if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId)}}
    onPointerCancel={()=>{drag.current=null}} onLostPointerCapture={()=>{drag.current=null}}/>
}
