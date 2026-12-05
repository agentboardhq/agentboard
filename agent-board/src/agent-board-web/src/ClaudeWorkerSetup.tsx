import './SettingsForm.css'
import { useDraftReport } from './useDraftReport'
import { useState } from 'react'
import './CodexWorkerSetup.css'

export type ClaudePlan = {
  agent: string; project: string; channel: string; sender: string; task: string; cursor: string
  authorization: string; mode: 'review' | 'execute'; maxBudgetUsd: string; maxModelTurns: string
}

// Match the listener's exact principals, including its explicit legacy-admin exclusion.
const principal = /^(operator|agent:[a-z0-9][a-z0-9-]{0,79}|human:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
const whole = (value: string, minimum: number) => value === value.trim() && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= minimum

export function claudeSetupError(p: ClaudePlan, agents: readonly string[]): string {
  if (p.agent !== p.agent.trim() || !agents.includes(p.agent) || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(p.agent)) return 'Choose a separately enrolled worker agent.'
  if (![p.project, p.channel].every(v => v === v.trim() && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v))) return 'Enter the exact project and channel IDs.'
  if (p.sender !== p.sender.trim() || !principal.test(p.sender) || p.sender === 'human:00000000-0000-0000-0000-000000000001') return 'Enter an exact work-giver principal: operator, agent:ID or human:UUID. Legacy display names are not accepted.'
  if (!whole(p.task, 1)) return 'Enter one approved task ID.'
  if (!whole(p.cursor, 0)) return 'Enter the last reviewed message ID (0 only for an explicitly reviewed empty history).'
  if (!['review', 'execute'].includes(p.mode)) return 'Choose review or execute mode.'
  if (!p.authorization.trim()) return 'Describe the permitted work and its limits.'
  if (p.maxBudgetUsd !== p.maxBudgetUsd.trim() || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(p.maxBudgetUsd) || !Number.isFinite(Number(p.maxBudgetUsd)) || Number(p.maxBudgetUsd) < 0.01 || Number(p.maxBudgetUsd) > 100) return 'Enter a Claude budget from 0.01 to 100 USD per dispatch.'
  if (!whole(p.maxModelTurns, 1) || Number(p.maxModelTurns) > 200) return 'Enter 1 to 200 Claude model turns per dispatch.'
  return ''
}

export function claudeSetupPlan(p: ClaudePlan, agents: readonly string[]): string {
  const error = claudeSetupError(p, agents)
  if (error) throw new Error(error)
  // Quoted JSON keeps multiline scope from forging checklist entries; escaping markup also keeps
  // these values inert if someone later embeds this plain-text download in an HTML or Markdown page.
  const values = JSON.stringify({
    agent: p.agent, project: p.project, channel: p.channel, sender: p.sender,
    task: Number(p.task), cursor: Number(p.cursor), mode: p.mode, authorization: p.authorization,
    harness: 'claude', max_budget_usd: Number(p.maxBudgetUsd), max_model_turns: Number(p.maxModelTurns),
    listener_max_turns: 1, lifetime_turn_limit: 1, turn_timeout_seconds: 300,
  }, null, 2).replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
  return `AgentBoard Claude worker preparation PLAN — not executable

Status: plan only. No configuration, login verification or running worker is established.
Claude runner support is tested with a simulated CLI only. No real CLI trial is verified.
There is no equivalent Claude configure helper. This is not a listener configuration file.

Reviewed values (JSON-quoted data, not commands):
${values}

Local preparation checklist — requires separate explicit operator authorization:
[ ] Confirm the enrolled identity, project/channel, task scope and reviewed message cursor.
[ ] Verify both current board givesWork and the exact local sender principal. A display sender name is not authority.
[ ] Choose a dedicated <workspace> and separate absolute <private-profile> for claude_home; neither may contain the other.
[ ] Keep configuration, credentials, state and stop file outside the writable workspace. Never include credentials in this plan.
[ ] Arrange a reviewed local listener configuration using runner.harness = claude. Preserve existing state; this plan does not write it.
[ ] Verify the installed CLI version and every runner flag, permission boundary, hooks/MCP isolation and stream-json event shape.
[ ] Verify login and intended account in that private profile separately. The runner selects CLAUDE_CONFIG_DIR and strips inherited board/API credentials; real account attribution remains to be checked.
[ ] Review both required Claude caps: max_budget_usd and max_model_turns. They are per process; listener dispatch/lifetime limits and timeout are separate.
[ ] Review the default tools: Read, Glob, Grep in review mode; also Edit and Write in execute mode. No shell tools by default.
[ ] Authorize and observe one bounded fixture trial. Verify model, credential-source label, result, actual diff, denial, timeout/stop and duplicate handling.
[ ] Review local results and release for human review; model completion is not task acceptance. Stop the trial and verify no worker remains running.

Unverified boundaries and gaps:
- The runner constructs restricted, strict-MCP and no-prompt flags; their real CLI compatibility and containment are not verified. Windows .cmd/.bat shims are refused.
- Reported cost is a client estimate, not measured billing or remaining subscription quota. Claude quota reporting is not available through the Codex quota probe.
- Private live/result files do not establish full live viewer parity. Claude viewer integration remains unverified.
- Board chat is limited to Codex execute workers. Interactive Claude wake modules are separate from this headless pilot.
- Generating or downloading this plan performs no install, login, board write, local configuration or worker activation.
`
}

export function ClaudeWorkerSetup({ agents, project, onDirty }: { agents: readonly string[]; project?: string; onDirty?: (dirty: boolean) => void }) {
  const [plan, setPlan] = useState<ClaudePlan>({ agent: '', project: project || '', channel: '', sender: '', task: '', cursor: '', authorization: '', mode: 'review', maxBudgetUsd: '', maxModelTurns: '' })
  const [baseline] = useState(() => JSON.stringify(plan))
  const [reviewed, setReviewed] = useState(false)
  const [downloaded, setDownloaded] = useState(false)
  useDraftReport(JSON.stringify(plan) !== baseline || reviewed, onDirty)
  const change = <K extends keyof ClaudePlan>(key: K, value: ClaudePlan[K]) => {
    setPlan(p => ({ ...p, [key]: value })); setReviewed(false); setDownloaded(false)
  }
  const error = claudeSetupError(plan, agents)
  const download = () => {
    if (error || !reviewed) return
    const url = URL.createObjectURL(new Blob([claudeSetupPlan(plan, agents)], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = 'claude-worker-preparation-plan.txt'; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 0); setDownloaded(true)
  }
  return <section className="first-agent-guide codex-worker-setup settings-form" aria-label="Claude worker preparation">
    <h2>Prepare a Claude worker pilot</h2>
    <p>This produces a setup plan and checklist only. Claude support has simulated-CLI tests, not a verified real CLI trial. There is no equivalent Claude configure helper. This browser cannot verify local tools, paths or account login.</p>
    <p>Enroll a separate worker identity first. Keep its private profile outside a dedicated workspace. No credentials are entered here; preparation does not configure, authenticate or start a worker.</p>
    <div className="worker-setup-fields">
      <label>Worker agent<select value={plan.agent} onChange={e => change('agent', e.target.value)}><option value="">Choose the separately enrolled agent</option>{agents.map(a => <option key={a} value={a}>{a}</option>)}</select></label>
      {(['project', 'channel', 'sender', 'task', 'cursor'] as const).map(key => <label key={key}>{({ project: 'Project ID', channel: 'Channel ID', sender: 'Allowed work-giver principal', task: 'Approved task ID', cursor: 'Last reviewed message ID' })[key]}<input value={plan[key]} onChange={e => change(key, e.target.value)}/></label>)}
      <label>Trial mode<select value={plan.mode} onChange={e => change('mode', e.target.value as ClaudePlan['mode'])}><option value="review">Review</option><option value="execute">Execute approved task</option></select></label>
      <label>Permitted work and limits<textarea value={plan.authorization} onChange={e => change('authorization', e.target.value)}/></label>
      <label>Claude budget per dispatch (USD)<input inputMode="decimal" value={plan.maxBudgetUsd} onChange={e => change('maxBudgetUsd', e.target.value)}/></label>
      <label>Claude model turns per dispatch<input inputMode="numeric" value={plan.maxModelTurns} onChange={e => change('maxModelTurns', e.target.value)}/></label>
    </div>
    <p>Both current board work-giver permission and the exact local principal must allow work. This form changes neither. Review the message baseline before choosing the cursor.</p>
    <p>Both Claude caps are required: 0.01–100 USD and 1–200 model turns per dispatch. The proposed trial also allows one listener dispatch, a lifetime limit of one dispatch and a 300-second timeout. These are separate limits; a timeout does not bound spend.</p>
    <p>Claude quota reporting and full live viewer parity remain unverified. Reported cost is an estimate, not measured billing. The real CLI flags, account attribution and containment require an explicitly authorized pilot.</p>
    {error ? <p className="worker-setup-feedback" role="status">{error}</p> : <details><summary>Review Claude preparation plan</summary><pre>{claudeSetupPlan(plan, agents)}</pre></details>}
    <label className="worker-setup-consent"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)}/>I reviewed the plan and limits. Downloading does not configure, log in or start work.</label>
    <button type="button" className="primary" disabled={!!error || !reviewed} onClick={download}>Download Claude preparation plan</button>
    {downloaded && <p className="settings-feedback" role="status">Plan downloaded only. Configuration, login and a running worker have not been verified.</p>}
  </section>
}
