import { useState } from 'react'
import { CodexWorkerSetup } from './CodexWorkerSetup'
import { ClaudeWorkerSetup } from './ClaudeWorkerSetup'

export function WorkerSetup({ agents, project, expanded }: { agents: readonly string[]; project?: string; expanded: boolean }) {
  const [harness, setHarness] = useState('codex')
  return <section id="worker-setup-choice" hidden={!expanded} aria-label="Add worker setup">
    <label>Worker harness<select value={harness} onChange={e => setHarness(e.target.value)}>
      <option value="codex">Codex</option>
      <option value="claude">Claude (pilot preparation)</option>
    </select></label>
    {/* Keep both drafts mounted so switching harnesses or closing setup cannot discard reviewed scope. */}
    <div hidden={harness !== 'codex'}><CodexWorkerSetup agents={agents} project={project} expanded={true}/></div>
    <div hidden={harness !== 'claude'}><ClaudeWorkerSetup agents={agents} project={project}/></div>
  </section>
}
