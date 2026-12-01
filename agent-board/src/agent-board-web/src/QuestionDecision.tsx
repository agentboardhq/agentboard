import { useContext, useEffect, useRef, useState } from 'react'
import { newId, type Api, type Decision, type Message, type QuestionSpec } from './api'
import { Referenced, type Navigate } from './references'
import { DirectoryContext } from './ReferencePicker'
import { ActorName } from './HumanNames'
import './QuestionDecision.css'

function DecisionMaker({principal}:{principal:string}) {
  return <span title={principal}>{principal==='operator'?'Local administrator':<ActorName id={principal.startsWith('agent:')?principal.slice(6):principal}/>}</span>
}

export function QuestionDecision({ message, api, onNavigate, onChanged }: {
  message: Message; api: Api; onNavigate?: Navigate; onChanged?: (message: Message) => void
}) {
  const [data, setData] = useState<Decision | null>(null)
  const [choice, setChoice] = useState(''), [text, setText] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const retry = useRef<{ fingerprint: string; id: string } | null>(null)
  const sending = useRef(false)
  const path = '/messages/' + message.id
  const round = useRef<number | undefined>(undefined)
  function accept(d: Decision) {
    if (round.current !== d.message.questionRevision) { setChoice(''); setText(''); retry.current = null }
    round.current = d.message.questionRevision
    setData(d)
  }
  useEffect(() => {
    let active = true
    api<Decision>(path + '/decision').then(d => { if (active) accept(d) }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [api, path, message.resolvedAt, message.questionRevision])
  async function reload() {
    const d = await api<Decision>(path + '/decision'); accept(d); onChanged?.(d.message); return d
  }
  async function submit() {
    if (!data || sending.current || !choice || (choice === '__custom__' && !text.trim())) return
    const payload = { expectedRevision: data.message.questionRevision, optionId: choice === '__custom__' ? null : choice, text: text.trim() }
    const fingerprint = JSON.stringify(payload)
    if (retry.current?.fingerprint !== fingerprint) retry.current = { fingerprint, id: newId() }
    sending.current = true; setBusy(true); setError('')
    try {
      await api(path + '/answers', { method: 'POST', body: JSON.stringify({ ...payload, clientAnswerId: retry.current.id }) })
      await reload(); setChoice(''); setText(''); retry.current = null
    } catch (e) { setError((e as Error).message); try { await reload() } catch { /* Keep the original failure and retry key. */ } }
    finally { sending.current = false; setBusy(false) }
  }
  const question = data?.message.question ?? message.question
  if (!question) return null
  const refs = data?.references ?? message.references
  return <section className="question-decision" aria-label={'Decision for question ^' + message.id}>
    <header><strong>Decision · round {data?.message.questionRevision ?? message.questionRevision ?? 1}</strong><span>For <DecisionMaker principal={question.decisionMaker}/></span></header>
    {question.taskId && <p>Task context: <Referenced text={'#' + question.taskId} references={refs} onNavigate={onNavigate}/>. Answering does not complete this task.</p>}
    <p className="muted">Choose one path or write your own. A recommendation is not an answer or permission to act.</p>
    <fieldset disabled={busy || !data?.canAnswer}><legend>Suggested paths</legend>
      {question.options.map((option, i) => <label className="decision-choice" key={option.id}>
        <input type="radio" name={'decision-' + message.id} value={option.id} checked={choice === option.id} onChange={() => setChoice(option.id)}/>
        <span><strong>{i + 1}. <Referenced text={option.label} references={refs} onNavigate={onNavigate}/></strong>
          {question.recommendedOptionId === option.id && <small className="decision-recommended">Recommended</small>}
          <span><Referenced text={option.description} references={refs} onNavigate={onNavigate}/></span></span>
      </label>)}
      <label className="decision-choice"><input type="radio" name={'decision-' + message.id} value="__custom__" checked={choice === '__custom__'} onChange={() => setChoice('__custom__')}/><strong>Other / custom answer</strong></label>
      {question.recommendationReason && <p><Referenced text={question.recommendationReason} references={refs} onNavigate={onNavigate}/></p>}
      <label>{choice === '__custom__' ? 'Your answer' : 'Explanation (optional)'}<textarea aria-label="Decision answer or explanation" value={text} maxLength={2000} onChange={e => setText(e.target.value)}/></label>
    </fieldset>
    {data?.canAnswer ? <button type="button" className="primary" disabled={busy || !choice || (choice === '__custom__' && !text.trim())} onClick={() => void submit()}>{busy ? 'Submitting…' : 'Submit answer'}</button>
      : <p role="status">{!data ? 'Loading decision…' : data.message.resolvedAt ? 'Answer recorded' : 'Waiting for the named decision-maker'}</p>}
    {error && <div role="alert" className="error">{error} <button type="button" disabled={busy} onClick={() => void reload().then(()=>setError('')).catch(e=>setError(e.message))}>Refresh decision</button></div>}
    {!!data?.answers.length && <div className="decision-history"><h4>Recorded answers</h4>{data.answers.map(answer => <article key={answer.revision}>
      <strong>Round {answer.revision} · <DecisionMaker principal={answer.principal}/></strong><time>{new Date(answer.createdAt).toLocaleString()}</time>
      <p><Referenced text={answer.snapshot.selectedOption ? answer.snapshot.selectedOption.label + '\n' + answer.snapshot.selectedOption.description : 'Custom answer'} references={refs} onNavigate={onNavigate}/></p>
      {answer.text && <p><Referenced text={answer.text} references={refs} onNavigate={onNavigate}/></p>}
      <a href={'#message/' + answer.replyId}>Reply ^{answer.replyId}</a>
      <details><summary>Question at submission</summary><p><Referenced text={answer.snapshot.body} references={refs} onNavigate={onNavigate}/></p></details>
    </article>)}{data.hasMore && <button type="button" disabled={busy} onClick={async () => {
      setBusy(true); try { const older=await api<Decision>(path+'/decision?beforeRevision='+data.nextBeforeRevision); setData({...data,answers:[...data.answers,...older.answers],references:[...data.references,...older.references],hasMore:older.hasMore,nextBeforeRevision:older.nextBeforeRevision}) } catch(e) {setError((e as Error).message)} finally {setBusy(false)}
    }}>Older answers</button>}</div>}
    {data?.canReopen && <button type="button" disabled={busy} onClick={async () => {
      if(sending.current)return; sending.current=true;setBusy(true);setError('')
      try { await api(path+'/reopen-decision',{method:'POST',body:JSON.stringify({expectedRevision:data.message.questionRevision})}); await reload(); setChoice('');setText('');retry.current=null }
      catch(e){setError((e as Error).message);try{await reload()}catch{/* Keep the mutation failure. */}}
      finally{sending.current=false;setBusy(false)}
    }}>Reopen for another decision</button>}
  </section>
}

export function QuestionEditor({ value, onChange, disabled }: { value: QuestionSpec | null; onChange: (value: QuestionSpec | null) => void; disabled: boolean }) {
  const directory=useContext(DirectoryContext)
  const people=[{id:'operator',name:'Local administrator'},...(directory?.agents??[]).map(a=>({id:'agent:'+a.id,name:a.id+' (agent)'})),...(directory?.humans??[]).filter(h=>h.id!=='human:00000000-0000-0000-0000-000000000001').map(h=>({id:h.id,name:h.name+' (human)'}))]
  return <div className="question-editor">
    <label><input type="checkbox" checked={!!value} disabled={disabled} onChange={e=>onChange(e.target.checked ? {options:[{id:'choice-1',label:'',description:''}],decisionMaker:''} : null)}/>Offer suggested paths</label>
    {value && <fieldset disabled={disabled}><legend>Decision setup</legend>
      <label>Who should answer?<select required aria-label="Who should answer?" value={value.decisionMaker} onChange={e=>onChange({...value,decisionMaker:e.target.value})}><option value="">Choose a person or agent</option>{value.decisionMaker&&!people.some(p=>p.id===value.decisionMaker)&&<option value={value.decisionMaker}>{value.decisionMaker} (not in current directory)</option>}{people.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>{!directory&&<p>The people directory is loading or unavailable. Reopen this view to refresh it.</p>}
      <p>A team or broadcast still needs one named decision-maker. No answer grants execution permissions.</p>
      {value.options.map((o,i)=><div key={o.id} className="decision-editor-option">
        <label>Choice {i+1}<input required maxLength={120} aria-label={'Choice '+(i+1)+' label'} value={o.label} onChange={e=>onChange({...value,options:value.options.map(x=>x.id===o.id?{...x,label:e.target.value}:x)})}/></label>
        <label>Explanation / tradeoff<textarea maxLength={1000} aria-label={'Choice '+(i+1)+' explanation'} value={o.description} onChange={e=>onChange({...value,options:value.options.map(x=>x.id===o.id?{...x,description:e.target.value}:x)})}/></label>
        {value.options.length>1 && <button type="button" onClick={()=>onChange({...value,options:value.options.filter(x=>x.id!==o.id),recommendedOptionId:value.recommendedOptionId===o.id?null:value.recommendedOptionId,recommendationReason:value.recommendedOptionId===o.id?null:value.recommendationReason})}>Remove choice {i+1}</button>}
      </div>)}
      {value.options.length<5 && <button type="button" onClick={()=>onChange({...value,options:[...value.options,{id:newId(),label:'',description:''}]})}>Add choice</button>}
      <label>Recommendation<select value={value.recommendedOptionId??''} onChange={e=>onChange({...value,recommendedOptionId:e.target.value||null,recommendationReason:e.target.value?value.recommendationReason:null})}><option value="">None</option>{value.options.map((o,i)=><option key={o.id} value={o.id}>{i+1}. {o.label||'Untitled'}</option>)}</select></label>
      {value.recommendedOptionId && <label>Why recommended<textarea maxLength={1000} value={value.recommendationReason??''} onChange={e=>onChange({...value,recommendationReason:e.target.value})}/></label>}
      <label>Related task (optional)<input type="number" min={1} value={value.taskId??''} onChange={e=>onChange({...value,taskId:e.target.value?Number(e.target.value):null})}/></label>
      <p>Other / custom answer is always available. Choices cannot be edited after posting; ask a new question to change them.</p>
    </fieldset>}
  </div>
}

export function TaskQuestions({ taskId, api, onNavigate }: { taskId: number; api: Api; onNavigate?: Navigate }) {
  const [items,setItems]=useState<Message[]>([]),[more,setMore]=useState(false),[error,setError]=useState('')
  useEffect(()=>{let live=true;api<{items:Message[];hasMore:boolean}>('/tasks/'+taskId+'/questions').then(p=>{if(live){setItems(p.items);setMore(p.hasMore)}}).catch(e=>{if(live)setError(e.message)});return()=>{live=false}},[api,taskId])
  return <section aria-label="Related decisions"><h4>Related decisions</h4>{error&&<p role="alert">{error}</p>}{!items.length&&!error&&<p>No structured questions linked to this task.</p>}{items.map(m=><details key={m.id}><summary>^{m.id} · {m.resolvedAt?'Answered':'Pending'} · {m.body.slice(0,120)}</summary><QuestionDecision message={m} api={api} onNavigate={onNavigate} onChanged={changed=>setItems(current=>current.map(x=>x.id===changed.id?changed:x))}/><a href={'#message/'+m.id}>Open question ^{m.id}</a></details>)}{more&&<p>Showing the latest 100. Read older questions in the message board.</p>}<p>Pending decisions are context, not a task-claim lock. Task completion and permissions remain separate.</p></section>
}
