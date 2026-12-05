import { useDraftReport } from './useDraftReport'
import { useState } from 'react'
import { CodexWorkerSetup } from './CodexWorkerSetup'
import { ClaudeWorkerSetup } from './ClaudeWorkerSetup'

export function WorkerSetup({ agents, project, expanded, onDirty }: { agents: readonly string[]; project?: string; expanded: boolean; onDirty?: (dirty: boolean) => void }) {
  const [harness, setHarness] = useState('codex')
  const [drafts, setDrafts] = useState<Record<string, boolean>>({})
  const [revision, setRevision] = useState(0)
  const dirty = harness !== 'codex' || Object.values(drafts).some(Boolean)
  useDraftReport(dirty, onDirty)
  function report(key: string, value: boolean) { setDrafts(old => old[key] === value ? old : { ...old, [key]: value }) }
  return <section id="worker-setup-choice" className="worker-setup-choice settings-form" hidden={!expanded} aria-label="Add worker setup">
    <div className="worker-setup-toolbar"><label>Worker harness<select value={harness} onChange={e => setHarness(e.target.value)}>
      <option value="codex">Codex</option>
      <option value="claude">Claude (pilot preparation)</option>
    </select></label>
    <button type="button" className="secondary" disabled={!dirty} onClick={() => { setHarness('codex'); setDrafts({}); setRevision(value => value + 1) }}>Discard setup drafts</button></div>
    {/* Keep both drafts mounted so switching harnesses or closing setup cannot discard reviewed scope. */}
    <div hidden={harness !== 'codex'}><CodexWorkerSetup key={revision} onDirty={value => report('codex', value)} agents={agents} project={project} expanded={true}/></div>
    <div hidden={harness !== 'claude'}><ClaudeWorkerSetup key={revision} onDirty={value => report('claude', value)} agents={agents} project={project}/></div>
  </section>
}
