import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowUp, Bot, Check, ChevronDown, Copy, Folder, ListChecks, LoaderCircle, MessageSquare, Square, Wifi, WifiOff } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import './AssistantSessions.css'
import { createApi, newId } from './api'
import { AssistantWork } from './AssistantWork'
import { CodexWorkerUsage } from './CodexWorkerUsage'
import { formatLoadedTranscript } from './assistantTranscriptExport'

type Worker = { agentId: string; workspace: string; model: string; connected: boolean; online: boolean; canSend: boolean; autoStartTasks?: boolean }
type Item = { id: string; kind: 'text' | 'activity' | 'approval' | 'question'; text: string; promptId?: string | null; execpolicyAmendment?: unknown }
type Turn = { id: string; principal: string; prompt: string; createdAt: string; taskId?: number | null; state: {status: string; items: Item[]; error?: string | null} }
type Session = { agentId: string; online: boolean; connected: boolean; workspace: string; model: string; turns: Turn[]; historyLimit: number }
type History = {agent: string; turns: Turn[]; initialized: boolean; cursor: string | null; hasMore: boolean; loading: boolean; error: string}
type HistoryPage = {agentId: string; items: Turn[]; hasMore: boolean; nextBeforeTurnId: string | null}
type ScrollAnchor = {agent: string; id?: string; offset: number; top: number; height: number}
const emptyHistory = (agent: string): History => ({agent,turns:[],initialized:false,cursor:null,hasMore:false,loading:false,error:''})
function compareTurns(a: Turn, b: Turn) {
  // PostgreSQL retains microseconds. Date.parse alone would reorder distinct turns
  // inside one millisecond by UUID, losing the server's pagination order.
  const milliseconds = Date.parse(a.createdAt) - Date.parse(b.createdAt)
  if (milliseconds) return milliseconds
  const fraction = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(7,'0').slice(3)
  const af = fraction(a.createdAt), bf = fraction(b.createdAt)
  return af < bf ? -1 : af > bf ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
function mergeTurns(older: Turn[], newer: Turn[]) {
  return [...new Map([...older,...newer].map(turn => [turn.id,turn])).values()].sort(compareTurns)
}
type ControlRetry = {requestId: string; key: string; payload: string}
const composerLimit = 16000
type PromptReuse = {agent:string;turnId:string;prompt:string;draft:string;revision:number}
type Composer = { draft: string; revision: number; error: string; pending: boolean; controlNotice: string; retry: {requestId: string; text: string} | null; answers: Record<string,{text:string}>; controlRetry: ControlRetry | null }
const emptyComposer = (): Composer => ({draft:'',revision:0,error:'',pending:false,controlNotice:'',retry:null,answers:{},controlRetry:null})
const promptKey = (turn: Turn, item?: Item) => JSON.stringify([turn.id,item?.id ?? null,item?.promptId ?? null])
const validRule = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= 32
  && value.every(token => typeof token === 'string' && token.trim().length > 0 && token.length <= 1024)
  && value.reduce((length,token) => length + token.length,0) <= 8192
type RuleChoice = {agent:string;turnId:string;itemId:string;signature:string;rule:string[]}
const ruleSignature = (item:Item) => JSON.stringify([item.id,item.kind,item.promptId,item.text,item.execpolicyAmendment])
type AssistantSessionsProps = { token: string; initialAgent?: string; onBack: () => void; onLegacy?: () => void; showAllowance?: boolean }
const active = (turn: Turn) => ['queued', 'running', 'waiting'].includes(turn.state.status)

const record = (value: unknown): value is Record<string,unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const nullableString = (value: unknown) => value == null || typeof value === 'string'
const positiveInteger = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
function validSession(value: unknown, expectedAgent: string): value is Session {
  // Validate the whole snapshot before delivery: partial acceptance could prune drafts
  // or grant controls from a malformed update. Optional nulls match the API contract.
  if (!record(value) || value.agentId !== expectedAgent || !nonempty(value.agentId)
    || typeof value.online !== 'boolean' || typeof value.connected !== 'boolean'
    || !nonempty(value.workspace) || !nonempty(value.model) || !positiveInteger(value.historyLimit)
    || !Array.isArray(value.turns) || (value.autoStartTasks !== undefined && typeof value.autoStartTasks !== 'boolean')) return false
  const turns = new Set<string>()
  return value.turns.every(turn => {
    if (!record(turn) || !nonempty(turn.id) || turns.has(turn.id) || !nonempty(turn.principal)
      || typeof turn.prompt !== 'string' || typeof turn.createdAt !== 'string' || !Number.isFinite(Date.parse(turn.createdAt))
      || (turn.taskId != null && !positiveInteger(turn.taskId)) || !record(turn.state)
      || !['queued','running','waiting','completed','interrupted','failed'].includes(turn.state.status as string)
      || !nullableString(turn.state.error) || !Array.isArray(turn.state.items)) return false
    turns.add(turn.id)
    const items = new Set<string>()
    return turn.state.items.every(item => {
      if (!record(item) || !nonempty(item.id) || items.has(item.id)
        || !['text','activity','approval','question'].includes(item.kind as string)
        || typeof item.text !== 'string' || !nullableString(item.promptId)) return false
      items.add(item.id)
      return true
    })
  })
}
function validHistoryPage(value: unknown, agent: string): value is HistoryPage {
  if (!record(value) || !Array.isArray(value.items)) return false
  const items=value.items
  return value.agentId === agent && items.length <= 50
    && typeof value.hasMore === 'boolean'
    && (value.hasMore ? value.items.length > 0 && value.nextBeforeTurnId === value.items[0]?.id : value.nextBeforeTurnId === null)
    && validSession({agentId:agent,online:false,connected:false,workspace:'history',model:'history',historyLimit:50,turns:value.items},agent)
    && items.every((turn,index) => index === 0 || compareTurns(items[index-1],turn) < 0)
}

/** TextDecoder carries partial UTF-8 characters and the line buffer carries partial JSON.
 * EOF means reconnect, never successful model completion. */
export async function readAssistantStream(response: Response, receive: (session: Session) => void, signal: AbortSignal, expectedAgent: string) {
  if (!response.ok) throw new Error(`Connection failed (${response.status}).`)
  if (!response.body) throw new Error('Streaming is unavailable.')
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal:true})
  let buffer = ''
  let cancellation: Promise<void> | undefined
  const cancel = () => { cancellation ??= reader.cancel().catch(() => {}); return cancellation }
  const abort = () => { void cancel() }
  signal.addEventListener('abort', abort, {once:true})
  try {
    while (!signal.aborted) {
      const {value, done} = await reader.read()
      if (signal.aborted) return
      buffer += decoder.decode(value, {stream: !done})
      if (buffer.length > 32_000_000) throw new Error('Conversation update exceeded the display limit.')
      const lines = buffer.split('\n'); buffer = lines.pop()!
      for (const line of lines) if (line.trim()) {
        if (signal.aborted) return
        const event: unknown = JSON.parse(line)
        if (!record(event) || typeof event.type !== 'string') throw new Error('Invalid conversation update.')
        if (event.type === 'snapshot') {
          if (!validSession(event.session, expectedAgent)) throw new Error('Invalid conversation snapshot.')
          receive(event.session)
        }
      }
      if (done) { if (buffer.trim()) throw new Error('Connection ended during an update.'); return }
    }
  } finally { signal.removeEventListener('abort', abort); await cancel(); reader.releaseLock() }
}

export function AssistantSessions(props: AssistantSessionsProps) {
  // Account changes discard all in-memory drafts and isolate late responses from the old account.
  return <AssistantSessionWorkspace key={props.token} {...props}/>
}

function copyWithoutClipboard(text: string) {
  if (typeof document.execCommand !== 'function') return false
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const input = focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement ? focused : null
  const caret = input && input.selectionStart !== null ? [input.selectionStart,input.selectionEnd,input.selectionDirection] as const : null
  const selection = window.getSelection()
  const ranges = selection ? Array.from({length:selection.rangeCount},(_,index)=>selection.getRangeAt(index).cloneRange()) : []
  const field = document.createElement('textarea')
  field.value=text;field.readOnly=true;field.tabIndex=-1;field.setAttribute('aria-hidden','true')
  field.style.cssText='position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(field)
  try {
    field.focus({preventScroll:true});field.select()
    return document.execCommand('copy')
  } finally {
    field.remove()
    focused?.focus({preventScroll:true})
    if (selection) {selection.removeAllRanges();ranges.forEach(range=>selection.addRange(range))}
    if (input && caret) input.setSelectionRange(caret[0],caret[1],caret[2] ?? undefined)
  }
}

function CopyReply({text}: {text:string}) {
  const [status,setStatus] = useState<'idle'|'pending'|'copied'|'failed'>('idle')
  const operation = useRef(0), busy = useRef(false), feedbackId = useId()
  useLayoutEffect(()=>{
    operation.current++;busy.current=false;setStatus('idle')
    return ()=>{operation.current++}
  },[text])
  async function copy() {
    if (busy.current || !text.trim()) return
    const id=++operation.current
    busy.current=true;setStatus('pending')
    try {
      // The HTTP fallback must run inside the click gesture, before any await.
      // A rejected async permission request is reported, never silently retried.
      if (typeof navigator.clipboard?.writeText === 'function') await navigator.clipboard.writeText(text)
      else if (!copyWithoutClipboard(text)) throw new Error('Copy unavailable')
      if(operation.current===id)setStatus('copied')
    } catch {if(operation.current===id)setStatus('failed')}
    finally {if(operation.current===id)busy.current=false}
  }
  if (!text.trim()) return null
  return <div className="assistant-copy-reply">
    <button type="button" disabled={status==='pending'} aria-describedby={feedbackId} onClick={()=>void copy()}><Copy size={14} aria-hidden="true"/>Copy reply</button>
    <span id={feedbackId} role="status" aria-live="polite">{status==='pending'?'Copying…':status==='copied'?'Copied.':status==='failed'?'Could not copy. Select the reply text and copy it manually.':''}</span>
  </div>
}

function DownloadLoadedChat({agent,turns,liveIds}: {agent:string;turns:Turn[];liveIds:ReadonlySet<string>}) {
  const [feedback,setFeedback] = useState(''), descriptionId=useId()
  const downloads=useRef(new Map<string,ReturnType<typeof setTimeout>>())
  useEffect(()=>()=>{
    downloads.current.forEach((timer,url)=>{clearTimeout(timer);URL.revokeObjectURL(url)})
    downloads.current.clear()
  },[])
  function download() {
    if(!agent || !turns.length)return
    let url:string|undefined, link:HTMLAnchorElement|undefined
    try {
      const result=formatLoadedTranscript(agent,turns,liveIds,new Date())
      url=URL.createObjectURL(new Blob([result.text],{type:'text/plain;charset=utf-8'}))
      link=document.createElement('a');link.href=url;link.download=result.filename;link.hidden=true
      document.body.appendChild(link);link.click()
      // Keep the URL alive long enough for the browser to begin reading it.
      const resource=url
      downloads.current.set(resource,setTimeout(()=>{URL.revokeObjectURL(resource);downloads.current.delete(resource)},1000))
      url=undefined
      setFeedback('Download requested. Check your browser downloads.')
    } catch {setFeedback('Could not download the loaded chat. Try again in a browser that supports file downloads.')}
    finally {link?.remove();if(url)URL.revokeObjectURL(url)}
  }
  return <div className="assistant-export">
    <button type="button" disabled={!agent||!turns.length} aria-describedby={descriptionId} onClick={download}>Download loaded chat</button>
    <small id={descriptionId}>Text file of loaded messages only; older messages may be missing.</small>
    <span role="status" aria-live="polite">{feedback}</span>
  </div>
}

function AssistantSessionWorkspace({ token, initialAgent, onBack, onLegacy, showAllowance = false }: AssistantSessionsProps) {
  const allowanceApi = useMemo(() => createApi(token), [token])
  const [pane, setPane] = useState<'chat'|'work'>('chat')
  const [toolsOpen,setToolsOpen] = useState(()=>typeof window.matchMedia==='function' ? !window.matchMedia('(max-width: 600px)').matches : window.innerWidth>600)
  const toolsChoice=useRef(false), toolsPanel=useRef<HTMLDivElement>(null), toolsButton=useRef<HTMLButtonElement>(null), toolsId=useId()
  function showTools(open:boolean) {
    if(!open && toolsPanel.current?.contains(document.activeElement))toolsButton.current?.focus({preventScroll:true})
    setToolsOpen(open)
  }
  useEffect(()=>{
    if(typeof window.matchMedia!=='function')return
    const media=window.matchMedia('(max-width: 600px)')
    const resize=()=>{if(!toolsChoice.current)showTools(!media.matches)}
    media.addEventListener('change',resize)
    return ()=>media.removeEventListener('change',resize)
  },[])
  const [workers, setWorkers] = useState<Worker[]>([]), [selected, setSelected] = useState(initialAgent ?? '')
  const [session, setSession] = useState<Session | null>(null)
  const [history,setHistory] = useState<History>(()=>emptyHistory(initialAgent ?? ''))
  const historyRef = useRef(history), historyRequest = useRef<AbortController | null>(null)
  const liveRevisions = useRef(new Map<string,number>()), liveIds = useRef(new Set<string>())
  const prependAnchor = useRef<ScrollAnchor | null>(null), pendingAnchor = useRef<ScrollAnchor | null>(null)
  const [search,setSearch] = useState(''), [searchTarget,setSearchTarget] = useState<string | null>(null)
  const [connection, setConnection] = useState<'connecting'|'connected'|'reconnecting'>('connecting')
  const [rosterError, setRosterError] = useState(''), [workersLoaded, setWorkersLoaded] = useState(false)
  const [composers, setComposers] = useState<Record<string,Composer>>({})
  const composerRef = useRef(composers), mounted = useRef(true)
  const composerInput = useRef<HTMLTextAreaElement>(null), replaceButton = useRef<HTMLButtonElement>(null), reuseOrigin = useRef<HTMLButtonElement | null>(null)
  const [reuse,setReuse] = useState<PromptReuse | null>(null), reuseRef=useRef<PromptReuse | null>(null)
  const [reuseNotice,setReuseNotice] = useState<{turnId:string;text:string} | null>(null)
  const [connectionError, setConnectionError] = useState('')
  const [ruleChoice,setRuleChoice] = useState<RuleChoice | null>(null), ruleRef=useRef<RuleChoice | null>(null)
  const ruleConfirm = useRef<HTMLDivElement>(null), ruleOrigin=useRef<HTMLButtonElement | null>(null)
  const authority=useRef({selected,session,canSend:false as boolean})
  function clearRule() {ruleRef.current=null;setRuleChoice(null)}
  const {draft, error: sendError, pending, controlNotice, answers} = composers[selected] ?? emptyComposer()
  // StringLength on AssistantPrompt counts UTF-16 units of the trimmed text we submit.
  const draftLength = draft.trim().length, draftTooLong = draftLength > composerLimit
  const composerLengthId = useId(), composerLimitId = useId()
  const error = sendError || connectionError || rosterError
  function updateComposer(agent: string, update: (current: Composer) => Composer) {
    if (!mounted.current) return
    // The ref also locks submission before React renders, including Enter followed by submit.
    const next = {...composerRef.current,[agent]:update(composerRef.current[agent] ?? emptyComposer())}
    composerRef.current = next; setComposers(next)
  }
  function setDraft(value: string | ((previous: string) => string)) {
    reuseRef.current=null;setReuse(null);setReuseNotice(null)
    updateComposer(selected, current => ({...current,draft:typeof value === 'function' ? value(current.draft) : value,revision:current.revision+1}))
  }
  function selectAssistant(agent:string) {
    clearRule()
    reuseRef.current=null;setReuse(null);setReuseNotice(null);setSelected(agent)
  }
  function applyPrompt(turnId:string,prompt:string) {
    setDraft(prompt)
    setReuseNotice({turnId,text:'Draft ready for editing. Nothing has been sent.'})
    composerInput.current?.focus({preventScroll:true})
  }
  function reusePrompt(turn:Turn,origin:HTMLButtonElement) {
    reuseRef.current=null;setReuse(null);setReuseNotice(null);reuseOrigin.current=origin
    if(turn.prompt.length>composerLimit) {
      setReuseNotice({turnId:turn.id,text:`This prompt exceeds the ${composerLimit.toLocaleString('en-US')}-character draft limit. Your draft was kept; copy and shorten the prompt manually.`})
      return
    }
    const current=composerRef.current[selected] ?? emptyComposer()
    if(current.draft.length && current.draft!==turn.prompt) {
      const choice={agent:selected,turnId:turn.id,prompt:turn.prompt,draft:current.draft,revision:current.revision}
      reuseRef.current=choice;setReuse(choice)
    } else applyPrompt(turn.id,turn.prompt)
  }
  function replaceDraft(choice:PromptReuse) {
    const current=composerRef.current[selected] ?? emptyComposer()
    // A confirmation authorizes one exact draft revision, never a later edit or send result.
    if(!mounted.current || reuseRef.current!==choice || choice.agent!==selected
      || current.revision!==choice.revision || current.draft!==choice.draft)return
    applyPrompt(choice.turnId,choice.prompt)
  }
  function cancelReuse() {
    reuseRef.current=null;setReuse(null);reuseOrigin.current?.focus({preventScroll:true})
  }
  useLayoutEffect(()=>{if(reuse)replaceButton.current?.focus({preventScroll:true})},[reuse])
  function setAnswer(turn: Turn, item: Item, text: string) {
    const key = promptKey(turn,item)
    updateComposer(selected, current => ({...current,answers:{...current.answers,[key]:{text}},
      controlRetry:current.controlRetry?.key === key ? null : current.controlRetry}))
  }
  function receiveSession(value: Session) {
    authority.current.session=value
    const choice=ruleRef.current
    const turn=value.turns.find(turn=>turn.id===choice?.turnId)
    const item=turn?.state.items.find(item=>item.id===choice?.itemId)
    if(choice && (value.agentId!==choice.agent || !value.online || !value.connected || !turn || !active(turn)
      || !item || ruleSignature(item)!==choice.signature))clearRule()
    // Only authoritative snapshots prune drafts: switching away is not resolution.
    const live = new Set(value.turns.filter(active).flatMap(turn => [promptKey(turn),
      ...turn.state.items.filter(item => item.kind === 'question' || item.kind === 'approval').map(item => promptKey(turn,item))]))
    updateComposer(value.agentId, current => ({...current,
      answers:Object.fromEntries(Object.entries(current.answers).filter(([key]) => live.has(key))),
      controlRetry:current.controlRetry && live.has(current.controlRetry.key) ? current.controlRetry : null}))
    const previous = historyRef.current.agent === value.agentId ? historyRef.current : emptyHistory(value.agentId)
    const overlap = value.turns.some(turn => previous.turns.some(old => old.id === turn.id))
    const first = !previous.initialized
    // A reconnect can skip more than the live fifty-turn window. Keep cached rows,
    // but let explicit paging fill the unknown interval rather than skip it forever.
    const gap = !first && value.turns.length >= value.historyLimit && !overlap
    liveIds.current=new Set(value.turns.map(turn=>turn.id))
    value.turns.forEach(turn=>liveRevisions.current.set(turn.id,(liveRevisions.current.get(turn.id) ?? 0)+1))
    const next = {...previous,turns:mergeTurns(previous.turns,value.turns),initialized:true,
      ...(first || gap ? {cursor:value.turns[0]?.id ?? null,hasMore:value.turns.length >= value.historyLimit} : {})}
    historyRef.current = next; setHistory(next)
    setSession(value);setConnection('connected');setConnectionError('')
  }
  useEffect(() => { mounted.current=true; return () => { mounted.current=false } }, [])
  const viewport = useRef<HTMLDivElement>(null), transcriptId = useId()
  const scroll = useRef({agent:'',follow:true,top:0,pane:'chat' as 'chat'|'work'})
  const [showJump, setShowJump] = useState(false)
  const visibleTurns = history.agent === selected ? history.turns : []
  const searchText = search.trim().toLocaleLowerCase()
  const matches = useMemo(()=>searchText ? visibleTurns.filter(turn =>
    [turn.prompt,...turn.state.items.filter(item=>item.kind==='text').map(item=>item.text)].some(text=>text.toLocaleLowerCase().includes(searchText))) : [],[visibleTurns,searchText])
  const matchIndex = matches.findIndex(turn=>turn.id===searchTarget)
  const worker = workers.find(w => w.agentId === selected)
  const isLiveTurn = (turn: Turn) => session?.agentId === selected && session.turns.some(value=>value.id===turn.id)
  const running = session?.agentId === selected ? session.turns.find(active) : undefined
  const connected = connection === 'connected' && session?.agentId === selected
  const canSend = connected && session.online && session.connected && worker?.canSend && !rosterError
  authority.current={selected,session,canSend:!!canSend}
  useLayoutEffect(()=>{if(!canSend)clearRule()},[canSend])
  useLayoutEffect(()=>{if(ruleChoice){ruleConfirm.current?.focus({preventScroll:true});ruleConfirm.current?.scrollIntoView?.({block:'start'})}},[ruleChoice])
  function rememberRule(turn:Turn,item:Item,origin:HTMLButtonElement) {
    if(!canSend || pending || !isLiveTurn(turn) || !active(turn) || item.kind!=='approval'
      || !nonempty(item.promptId) || !validRule(item.execpolicyAmendment))return
    const choice={agent:selected,turnId:turn.id,itemId:item.id,signature:ruleSignature(item),rule:[...item.execpolicyAmendment]}
    ruleOrigin.current=origin;ruleRef.current=choice;setRuleChoice(choice)
  }
  function confirmRule(choice:RuleChoice) {
    const latest=authority.current
    const turn=latest.session?.agentId===choice.agent ? latest.session.turns.find(turn=>turn.id===choice.turnId) : undefined
    const item=turn?.state.items.find(item=>item.id===choice.itemId)
    if(!mounted.current || ruleRef.current!==choice || latest.selected!==choice.agent || !latest.canSend
      || !turn || !active(turn) || !item || item.kind!=='approval' || !nonempty(item.promptId)
      || !validRule(item.execpolicyAmendment) || ruleSignature(item)!==choice.signature)return
    clearRule();void control('approveRule',turn,item,choice.rule)
  }
  const connectionLabel = !selected ? 'Choose an assistant' : !connected ? connection === 'reconnecting' ? 'Reconnecting' : 'Connecting'
    : !session.online ? 'Host offline' : !session.connected ? 'Sign-in needed' : !canSend ? 'Read-only' : 'Ready'
  const unavailable = !selected ? 'Choose an assistant to read its conversation and prepare a message.'
    : !connected ? connection === 'reconnecting' ? 'Conversation updates disconnected. Reconnecting automatically; sending is paused and your draft is kept.' : 'Connecting to conversation updates. You can prepare a draft while you wait.'
    : !session.online ? 'The assistant host is offline. Ask its operator to start or reconnect it; your draft is kept.'
    : !session.connected ? 'The host is online, but its assistant account needs sign-in. Ask its operator to sign in; your draft is kept.'
    : rosterError ? 'Assistant access could not be refreshed. Sending is paused while availability is checked again.'
    : !worker?.canSend ? 'You can read this conversation. Ask the board owner to check your work permission and host authorization before sending.' : ''
  // Snapshot envelopes can change without changing the transcript. Only content changes
  // should scroll; hidden panes have no meaningful layout measurements.
  const transcript = useMemo(() => JSON.stringify(visibleTurns), [visibleTurns])
  useLayoutEffect(() => {
    const returning = scroll.current.pane === 'work' && pane === 'chat'
    if (scroll.current.agent !== selected) {
      scroll.current = {agent:selected,follow:true,top:0,pane}; setShowJump(false)
    }
    scroll.current.pane = pane
    const el = viewport.current
    if (!el || pane !== 'chat' || session?.agentId !== selected) return
    const anchor = prependAnchor.current
    if (anchor?.agent === selected) {
      const row = [...el.querySelectorAll<HTMLElement>('[data-turn-id]')].find(item=>item.dataset.turnId===anchor.id)
      el.scrollTop = row ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset
        : anchor.top + el.scrollHeight - anchor.height
      scroll.current.top = el.scrollTop; scroll.current.follow = false
      setShowJump(el.scrollHeight-el.scrollTop-el.clientHeight>4); prependAnchor.current=null
    } else if (scroll.current.follow) el.scrollTop = el.scrollHeight
    else if (returning) el.scrollTop = scroll.current.top
  }, [selected,pane,transcript,session?.agentId])
  function jumpToLatest(focusTranscript = false) {
    scroll.current.follow = true; setShowJump(false)
    if (viewport.current) {
      viewport.current.scrollTop = viewport.current.scrollHeight
      if (focusTranscript) viewport.current.focus({preventScroll:true})
    }
  }
  function captureAnchor(): ScrollAnchor | null {
    const el = viewport.current
    if (!el || scroll.current.pane !== 'chat') return pendingAnchor.current
    const top = el.getBoundingClientRect().top
    const row = [...el.querySelectorAll<HTMLElement>('[data-turn-id]')].find(item=>item.getBoundingClientRect().bottom>top)
    return {agent:selected,id:row?.dataset.turnId,offset:row ? row.getBoundingClientRect().top-top : 0,top:el.scrollTop,height:el.scrollHeight}
  }
  function findMatch(index: number, focus = true) {
    const turn = matches[index], el = viewport.current
    if (!turn || !el) return
    setSearchTarget(turn.id);scroll.current.follow=false
    const row = [...el.querySelectorAll<HTMLElement>('[data-turn-id]')].find(item=>item.dataset.turnId===turn.id)
    if (row) {
      el.scrollTop += row.getBoundingClientRect().top-el.getBoundingClientRect().top
      scroll.current.top=el.scrollTop
      if (focus) row.focus({preventScroll:true})
    }
    setShowJump(el.scrollHeight-el.scrollTop-el.clientHeight>4)
  }
  useLayoutEffect(()=>{setSearchTarget(null);if(searchText && matches.length)findMatch(0,false)},[searchText]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(()=>{if(searchTarget && !matches.some(turn=>turn.id===searchTarget))setSearchTarget(null)},[matches,searchTarget])
  async function loadOlder() {
    const current = historyRef.current
    if (current.agent !== selected || !current.initialized || !current.hasMore || !current.cursor || current.loading) return
    const agent=selected, cursor=current.cursor, abort=new AbortController()
    const revisions=new Map(liveRevisions.current)
    historyRequest.current=abort;pendingAnchor.current=captureAnchor()
    historyRef.current={...current,loading:true,error:''};setHistory(historyRef.current)
    try {
      const page: unknown = await request('/'+encodeURIComponent(agent)+'/history?beforeTurnId='+encodeURIComponent(cursor)+'&limit=50',undefined,abort.signal)
      if (abort.signal.aborted || !mounted.current || historyRef.current.agent !== agent) return
      const boundary = historyRef.current.turns.find(turn=>turn.id===cursor)
      if (!validHistoryPage(page,agent) || page.nextBeforeTurnId === cursor
        || (boundary && page.items.some(turn=>compareTurns(turn,boundary)>=0))) throw new Error('Invalid history page')
      const latest=historyRef.current
      // History refreshes stale cached rows after outages, but cannot overwrite
      // the current live window or any live update received during this request.
      const protectedRows=latest.turns.filter(turn=>liveIds.current.has(turn.id)
        || liveRevisions.current.get(turn.id)!==revisions.get(turn.id))
      const turns=mergeTurns(mergeTurns(latest.turns,page.items),protectedRows)
      prependAnchor.current=JSON.stringify(turns)!==JSON.stringify(latest.turns)?captureAnchor():null
      const next={...latest,turns,loading:false,error:'',
        ...(latest.cursor === cursor ? {cursor:page.nextBeforeTurnId,hasMore:page.hasMore} : {})}
      historyRef.current=next;setHistory(next)
    } catch {
      if (!abort.signal.aborted && mounted.current && historyRef.current.agent===agent) {
        historyRef.current={...historyRef.current,loading:false,error:'Could not load older messages. Your loaded conversation is kept. Retry when ready.'};setHistory(historyRef.current)
      }
    } finally {if(historyRequest.current===abort)historyRequest.current=null}
  }
  async function request(path: string, body?: unknown, signal?: AbortSignal) {
    const response = await fetch('/api/v1/assistant-sessions' + path, {method: body === undefined ? 'GET' : 'POST', signal,
      headers: {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)})
    if (!response.ok) { const problem = await response.json().catch(() => ({})); throw new Error(problem.title || `Request failed (${response.status}).`) }
    return response.json()
  }
  useEffect(() => {
    const abort = new AbortController()
    let loading = false
    const load = async () => {
      // Serialize the entire read, including body decoding, so an older failure
      // cannot overwrite availability from a newer successful poll.
      if (loading || abort.signal.aborted) return
      loading = true
      try { const result = await request('', undefined, abort.signal); if (!abort.signal.aborted) {if(!result.items.find((value:Worker)=>value.agentId===authority.current.selected)?.canSend)clearRule();setWorkers(result.items); setWorkersLoaded(true); setRosterError(''); setSelected(old => old || result.items[0]?.agentId || '')} }
      catch { if (!abort.signal.aborted) {clearRule();setRosterError('Could not refresh assistant availability. Retrying automatically.')} }
      finally { loading = false }
    }
    void load(); const timer = window.setInterval(() => void load(), 10000)
    return () => { abort.abort(); clearInterval(timer) }
  }, [token]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSession(null); setConnection('connecting'); setConnectionError('')
    historyRequest.current?.abort();historyRequest.current=null
    historyRef.current=emptyHistory(selected);setHistory(historyRef.current)
    liveRevisions.current.clear();liveIds.current.clear()
    prependAnchor.current=pendingAnchor.current=null;setSearch('');setSearchTarget(null)
    if (!selected) return
    const abort = new AbortController()
    const connect = async () => {
      while (!abort.signal.aborted) {
        try {
          const response = await fetch('/api/v1/assistant-sessions/' + encodeURIComponent(selected) + '/stream', {headers: {Authorization:'Bearer '+token},signal:abort.signal})
          await readAssistantStream(response, receiveSession, abort.signal, selected)
          if (!abort.signal.aborted) {clearRule();setConnection('reconnecting')}
        } catch { if (!abort.signal.aborted) {clearRule();setConnection('reconnecting');setConnectionError('Could not receive conversation updates. Retrying automatically; your draft is kept.')} }
        if (!abort.signal.aborted) await new Promise<void>(resolve => {
          const finish = () => {clearTimeout(timer);abort.signal.removeEventListener('abort', finish);resolve()}
          const timer = setTimeout(finish, 1500)
          abort.signal.addEventListener('abort', finish, {once:true})
        })
      }
    }
    void connect(); return () => {abort.abort();historyRequest.current?.abort()}
  }, [selected, token])
  async function send() {
    const agent = selected, current = composerRef.current[agent] ?? emptyComposer()
    const text = current.draft.trim(), revision = current.revision
    if (!text || text.length > composerLimit || current.pending || running || !canSend) return
    const retry = current.retry?.text === text ? current.retry : {requestId:newId(),text}
    updateComposer(agent, value => ({...value,pending:true,error:'',retry}));jumpToLatest()
    try {
      await request('/'+encodeURIComponent(agent)+'/turns', {requestId:retry.requestId,text})
      updateComposer(agent, value => ({...value,pending:false,retry:null,draft:value.revision === revision ? '' : value.draft}))
    } catch (e) {updateComposer(agent, value => ({...value,pending:false,error:(e as Error).message + ' Your draft is kept. Retrying the same message is safe.'}))}
  }
  async function control(action: string, turn: Turn, item?: Item, rule?:string[]) {
    const agent = selected, current = composerRef.current[agent] ?? emptyComposer()
    const authoritative=session?.agentId===agent ? session.turns.find(value=>value.id===turn.id) : undefined
    if (current.pending || !canSend || !authoritative || !active(authoritative)
      || (item && !authoritative.state.items.some(value=>value.id===item.id && value.promptId===item.promptId && value.kind===item.kind))) return
    const key = promptKey(turn,item), answer = current.answers[key]
    if (action === 'answer' && !answer?.text.trim()) return
    if(action==='approveRule' && (!validRule(rule) || !item || JSON.stringify(rule)!==JSON.stringify(item.execpolicyAmendment)))return
    clearRule()
    const body = {turnId:turn.id,action,promptId:item?.promptId,text:action === 'answer' ? answer.text : item ? '' : null,
      ...(action==='approveRule' ? {execpolicyAmendment:rule} : {})}
    const payload = JSON.stringify(body)
    const retry = current.controlRetry?.key === key && current.controlRetry.payload === payload
      ? current.controlRetry : {requestId:newId(),key,payload}
    updateComposer(agent, value => ({...value,pending:true,error:'',controlNotice:'',controlRetry:retry}))
    try {
      await request('/'+encodeURIComponent(agent)+'/controls', {requestId:retry.requestId,...body})
      updateComposer(agent, value => ({...value,pending:false,controlRetry:null,
        answers:action === 'answer' && value.answers[key] === answer ? Object.fromEntries(Object.entries(value.answers).filter(([entry]) => entry !== key)) : value.answers,
        controlNotice:action === 'stop' ? 'Stop requested. Waiting for the assistant to confirm.' : action==='approveRule' ? 'Command approval and rule save requested. Waiting for the assistant to confirm.' : 'Sent. Waiting for the assistant to continue.'}))
    } catch (e) {updateComposer(agent, value => ({...value,pending:false,error:(e as Error).message + ' Retry explicitly to send the same action safely.'}))}
  }
  return <section className="assistant-studio" aria-label="Assistant workspace">
    <aside className="assistant-sidebar">
      <button className="assistant-back" onClick={onBack}><ArrowLeft size={16}/>Agents</button>
      <div className="assistant-brand"><span><Bot size={23}/></span><div><strong>Assistant chats</strong><small>Connected assistant workspaces</small></div></div>
      <div className="assistant-section-label">CONNECTED WORKSPACES</div>
      {workers.map(w => <button key={w.agentId} className={'assistant-worker '+(selected===w.agentId?'selected':'')} onClick={()=>selectAssistant(w.agentId)}>
        <Bot size={20}/><span><strong>{w.agentId}</strong><small>{w.agentId===selected ? (canSend && running ? (running.state.status==='waiting'?'Waiting for you':'Working') : connectionLabel) : w.online && w.connected ? 'Host online' : w.online ? 'Sign-in needed' : 'Host offline'}</small></span><i className={(w.agentId===selected ? canSend : w.online&&w.connected)?'online':''}/>
      </button>)}
      {!workers.length && <p className="assistant-muted">{rosterError || (!workersLoaded ? 'Loading assistants…' : 'No assistant hosts have connected yet. Ask the operator to connect an assistant host.')}</p>}
      <nav className="assistant-sections" aria-label="Assistant sections">
        <button aria-pressed={pane==='chat'} onClick={()=>setPane('chat')}><MessageSquare size={16}/>Chat</button>
        <button aria-pressed={pane==='work'} onClick={()=>setPane('work')}><ListChecks size={16}/>Work &amp; tasks{running && <span className="assistant-work-dot"/>}</button>
      </nav>
      {worker?.autoStartTasks && <p className="assistant-muted">Assigned tasks start automatically when this assistant is free.</p>}
      {showAllowance && selected && <details className="assistant-quota"><summary>Quota &amp; reset times</summary><CodexWorkerUsage compact api={allowanceApi} agentId={selected}/></details>}
      <div className="assistant-sidebar-bottom"><p>Conversations are visible to board participants. For private human conversations, use Private messages.</p>{onLegacy && <button onClick={onLegacy}>Open legacy worker monitor</button>}</div>
    </aside>
    <main className="assistant-main">
      <header className="assistant-header"><div><h1>{selected || 'Assistant workspace'}</h1><p><Folder size={14}/><span title={session?.workspace}>{session?.workspace || 'Choose an assistant to begin'}</span></p></div><span role="status" aria-label="Assistant connection" className={'assistant-connection '+(canSend?'connected':'')}>{connected?<Wifi size={15}/>:<WifiOff size={15}/>} {connectionLabel}</span></header>
      {unavailable && <p className="assistant-connection-help">{unavailable}</p>}
      <div hidden={pane!=='chat'} className="assistant-history-tools">
        <div className="assistant-tools-heading">
          <button type="button" ref={toolsButton} aria-expanded={toolsOpen} aria-controls={toolsId} onClick={()=>{toolsChoice.current=true;showTools(!toolsOpen)}}>Chat tools<ChevronDown size={14} aria-hidden="true"/></button>
          {!toolsOpen && searchText && <span className="assistant-search-active">Search active · {matches.length} {matches.length===1?'match':'matches'} in loaded messages</span>}
        </div>
        <div ref={toolsPanel} id={toolsId} hidden={!toolsOpen} className="assistant-tools-panel">
        <DownloadLoadedChat key={selected} agent={selected} turns={visibleTurns} liveIds={liveIds.current}/>
        <label>Search loaded messages<input type="search" value={search} onChange={event=>setSearch(event.target.value)} aria-describedby={transcriptId+'-search-scope'}/></label>
        <div className="assistant-search-navigation"><span role="status" aria-live="polite">{searchText ? matches.length ? matchIndex<0 ? `${matches.length} matching messages` : `${matchIndex+1} of ${matches.length} matching messages` : 'No matches in loaded messages' : `${visibleTurns.length} messages loaded`}</span>
          <button type="button" disabled={!matches.length} onClick={()=>findMatch(matchIndex<0?matches.length-1:(matchIndex-1+matches.length)%matches.length)}>Previous match</button>
          <button type="button" disabled={!matches.length} onClick={()=>findMatch(matchIndex<0?0:(matchIndex+1)%matches.length)}>Next match</button></div>
        <small id={transcriptId+'-search-scope'}>Search covers loaded messages only. Load older messages to search further back.</small>
        </div>
      </div>
      {pane==='work' && selected && <AssistantWork key={selected} api={allowanceApi} agentId={selected} current={running ? {...running,taskId:running.taskId ?? undefined} : undefined} loaded={session!==null} online={session?.online===true} onChat={()=>setPane('chat')} onTask={id=>{setDraft(previous=>(previous.trim()?previous+'\n\n':'')+`Read task #${id} using your AgentBoard tools. Check its current status and permissions, then work on it and keep the task updated. If it is already held by another agent, report that instead of duplicating the work.`);setPane('chat')}}/>}
      <div id={transcriptId} role="region" aria-label="Assistant conversation" tabIndex={0} hidden={pane!=='chat'} className="assistant-transcript" ref={viewport} onScroll={e=>{if(pane!=='chat'||scroll.current.agent!==selected)return;const el=e.currentTarget;scroll.current.top=el.scrollTop;scroll.current.follow=el.scrollHeight-el.scrollTop-el.clientHeight<=4;setShowJump(!scroll.current.follow);if(historyRef.current.loading)pendingAnchor.current=captureAnchor()}}>
        {history.agent===selected && history.initialized && <div className="assistant-history-loading">
          {history.hasMore ? <button type="button" disabled={history.loading} onClick={()=>void loadOlder()}>{history.loading?'Loading older messages…':history.error?'Retry older messages':'Load older messages'}</button> : <p>{visibleTurns.length?'Beginning of conversation':'No messages yet.'}</p>}
          {history.error && <p role="alert" className="assistant-error">{history.error}</p>}
        </div>}
        {!visibleTurns.length && <div className="assistant-welcome"><div className="assistant-welcome-icon"><Bot size={32}/></div><h2>What shall we work on?</h2><p>Ask a question, explore the workspace, or describe a change.<br/>You’ll see the reply and activity as the assistant works.</p><div className="assistant-starters">{['Explore this workspace and explain what is here.','What should we improve next?'].map(text=><button key={text} onClick={()=>setDraft(text)}>{text}<ArrowUp size={16}/></button>)}</div></div>}
        {visibleTurns.map(turn=><article className={'assistant-turn'+(turn.id===searchTarget?' assistant-search-match':'')} data-turn-id={turn.id} tabIndex={-1} key={turn.id}>
          <div className="assistant-user-message"><small>{turn.taskId ? <>Assigned task <a href={'#task/'+turn.taskId+'?in='}>#{turn.taskId}</a> · {turn.principal}</> : turn.principal}</small><p>{turn.prompt}</p>
            <div className="assistant-reuse-prompt">
              <button type="button" onClick={event=>reusePrompt(turn,event.currentTarget)}>Use as draft</button>
              {reuse?.agent===selected && reuse.turnId===turn.id && <div role="group" aria-label="Replace existing draft?">
                <p>You already have a different draft. Replace it with this prompt?</p>
                <button type="button" ref={replaceButton} onClick={()=>replaceDraft(reuse)}>Replace draft</button>
                <button type="button" onClick={cancelReuse}>Cancel</button>
              </div>}
              <span role="status" aria-live="polite">{reuseNotice?.turnId===turn.id?reuseNotice.text:''}</span>
            </div>
          </div>
          <div className="assistant-reply"><div className="assistant-avatar"><Bot size={18}/></div><div className="assistant-reply-content">
            <div className="assistant-reply-heading"><strong>{selected}</strong><small>{new Date(turn.createdAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</small></div>
            {turn.state.items.filter(i=>i.kind==='text').map(item=><div className="assistant-markdown" key={item.id}><ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown></div>)}
            <CopyReply key={JSON.stringify([selected,turn.id])} text={turn.state.items.filter(item=>item.kind==='text').map(item=>item.text).join('\n\n')}/>
            {turn.state.items.some(i=>i.kind==='activity') && <details className="assistant-activity"><summary><ChevronDown size={14}/> Activity · {turn.state.items.filter(i=>i.kind==='activity').length} updates</summary><ol>{turn.state.items.filter(i=>i.kind==='activity').map(item=><li key={item.id}>{item.text}</li>)}</ol></details>}
            {isLiveTurn(turn) && active(turn) && turn.state.items.filter(i=>i.kind==='approval'||i.kind==='question').map(item=><div className="assistant-question" key={item.id}><strong>{item.kind==='approval'?'Your approval is needed':'A question for you'}</strong><pre>{item.text}</pre>{item.kind==='question'?<><textarea aria-label="Answer to assistant" value={answers[promptKey(turn,item)]?.text||''} onChange={e=>setAnswer(turn,item,e.target.value)}/><button disabled={!canSend||pending||!answers[promptKey(turn,item)]?.text.trim()} onClick={()=>void control('answer',turn,item)}>Send answer</button></>:<div><button disabled={!canSend||pending} onClick={()=>void control('approve',turn,item)}>Approve once</button><button className="secondary" disabled={!canSend||pending} onClick={()=>void control('decline',turn,item)}>Decline</button>{canSend && nonempty(item.promptId) && validRule(item.execpolicyAmendment) && <button className="secondary" disabled={pending} onClick={event=>rememberRule(turn,item,event.currentTarget)}>Remember this command rule</button>}{ruleChoice?.turnId===turn.id && ruleChoice.itemId===item.id && <div className="assistant-rule-confirm" ref={ruleConfirm} tabIndex={-1} role="group" aria-label="Confirm command rule"><strong>Approve and save this command prefix?</strong><pre aria-label="Exact command prefix">{JSON.stringify(ruleChoice.rule)}</pre><p>This rule applies to future prefix-matching commands in the worker Codex home across sessions and restarts, including other workspaces. This is not permission for every command. Board permission changes do not delete saved rules. To revoke it later, ask the operator to remove the saved rule and restart the idle host.</p><button disabled={!canSend||pending} onClick={()=>confirmRule(ruleChoice)}>Approve and save rule</button><button className="secondary" onClick={()=>{clearRule();ruleOrigin.current?.focus()}}>Cancel rule</button></div>}</div>}</div>)}
            <div className="assistant-turn-status" role="status">{active(turn)&&isLiveTurn(turn)?<LoaderCircle size={13} className="assistant-spin"/>:turn.state.status==='completed'?<Check size={13}/>:null}{active(turn)&&!isLiveTurn(turn)?'Saved status: ':''}{({queued:'Waiting to start',running:'Working',waiting:'Waiting for you',completed:'Finished',interrupted:'Stopped',failed:'Failed'} as Record<string,string>)[turn.state.status]||turn.state.status}</div>
            {turn.state.error && <p className="assistant-error">{turn.state.error}</p>}
          </div></div>
        </article>)}
      </div>
      <footer hidden={pane!=='chat'} className="assistant-footer">
        {showJump && <button type="button" className="assistant-jump-latest" aria-controls={transcriptId} onClick={()=>jumpToLatest(true)}><ChevronDown size={16} aria-hidden="true"/>Jump to latest</button>}
        {error && <p role="alert" className="assistant-error">{error}</p>}
        {controlNotice && running && <p role="status" className="assistant-muted">{controlNotice}</p>}
        <form className="assistant-composer" onSubmit={e=>{e.preventDefault();void send()}}>
          <textarea ref={composerInput} rows={2} aria-label="Message to assistant" aria-describedby={`${composerLengthId} ${composerLimitId}`} aria-invalid={draftTooLong}
            placeholder={running?'The assistant is working. You can stop it below.':'Ask anything, or describe the work…'} value={draft} onChange={e=>setDraft(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send()}}}/>
          <p id={composerLimitId} role="status" aria-live="polite" className="assistant-composer-limit">{draftTooLong?'Message exceeds the 16,000-character limit. Shorten it before sending; your full draft is kept.':''}</p>
          <div><div className="assistant-composer-meta"><span><Folder size={13}/>{session?.model || 'Codex'} · Workspace access</span>
            <span id={composerLengthId} title="Outer whitespace is excluded. Some symbols, including emoji, count as two characters.">{draftLength.toLocaleString('en-US')} / 16,000 characters to send</span></div>
            {running?<button type="button" aria-label="Stop assistant" disabled={!canSend||pending} onClick={()=>void control('stop',running)}><Square size={15}/>Stop</button>:<button aria-label="Send message" disabled={!canSend||pending||!draft.trim()||draftTooLong}><ArrowUp size={18}/></button>}</div>
        </form>
        <p className="assistant-footnote">Enter to send · Shift+Enter for a new line · History survives reconnects</p>
      </footer>
    </main>
  </section>
}
