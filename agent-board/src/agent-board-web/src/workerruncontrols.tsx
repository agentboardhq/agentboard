export type WorkerRunEvidence = {
  state: 'active' | 'terminal' | 'unknown'
  freshness: 'current' | 'stale' | 'unknown'
  runId: string
  replyTo: number
}

export type WorkerClarificationEvidence = {
  state: 'current' | 'resolved' | 'unknown'
  taskId: number
  replyTo: number
}

export type WorkerControlDraft = {
  agentId: string
  action: 'steer' | 'answer' | 'stop'
  target: { kind: 'run'; runId: string; replyTo: number }
    | { kind: 'clarification'; taskId: number; replyTo: number }
}

export type WorkerRunControlsProps = {
  agentId: string
  capabilities: { steer: boolean; answer: boolean; stop: boolean }
  run?: WorkerRunEvidence | null
  clarification?: WorkerClarificationEvidence | null
  onPrepare: (draft: WorkerControlDraft) => void
  onShowComposer?: () => void
}

const positiveId = (id: number) => Number.isSafeInteger(id) && id > 0

// The caller must supply verified current evidence and refresh it as it expires. Saved
// activity or message prose cannot establish either a live run or permission to act.
export function WorkerRunControls({ agentId, capabilities, run, clarification, onPrepare, onShowComposer }: WorkerRunControlsProps) {
  if (!agentId.trim()) return null
  const live: WorkerControlDraft['target'] | null = run?.state === 'active'
    && run.freshness === 'current' && run.runId.trim() && positiveId(run.replyTo)
    ? { kind: 'run', runId: run.runId, replyTo: run.replyTo } : null
  const durable: WorkerControlDraft['target'] | null = clarification?.state === 'current'
    && positiveId(clarification.taskId) && positiveId(clarification.replyTo)
    ? { kind: 'clarification', taskId: clarification.taskId, replyTo: clarification.replyTo } : null
  // A current durable decision is the more specific stop target when both are supplied.
  const stopTarget = durable ?? live
  const actions: { action: WorkerControlDraft['action']; label: string; target: WorkerControlDraft['target'] }[] = []
  if (capabilities.steer === true && live) actions.push({ action: 'steer', label: 'Steer worker', target: live })
  if (capabilities.answer === true && durable) actions.push({ action: 'answer', label: 'Answer worker', target: durable })
  if (capabilities.stop === true && stopTarget) actions.push({ action: 'stop', label: 'Prepare stop', target: stopTarget })
  if (!actions.length) return null

  // Native buttons retain ordinary Tab/Enter/Space behavior; only the host's optional
  // composer callback moves focus, after it has received the prepared descriptor.
  return <div role="group" aria-label="Worker run controls" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
    {actions.map(({ action, label, target }) => <button key={action} type="button" className="secondary" onClick={() => {
      onPrepare({ agentId, action, target })
      onShowComposer?.()
    }}>{label}</button>)}
  </div>
}
