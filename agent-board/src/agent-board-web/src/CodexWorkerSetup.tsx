import './SettingsForm.css'
import { useDraftReport } from './useDraftReport'
import { useState } from 'react'
import './CodexWorkerSetup.css'

type Plan = { agent: string; project: string; channel: string; sender: string; task: string; cursor: string; authorization: string; mode: 'review' | 'execute'; assignments?: boolean }
const literal = (value: string) => "'" + value.replace(/'/g, "''") + "'"

export function setupError(p: Plan): string {
  if (![p.agent, p.project, p.channel].every(v => /^[a-z0-9][a-z0-9-]{0,63}$/.test(v))) return 'Choose an agent, project and channel using their exact IDs.'
  if (!/^(operator|agent:[a-z0-9][a-z0-9-]{0,63}|human:[0-9a-fA-F-]{36})$/.test(p.sender)) return 'Enter an exact work-giver principal: operator, agent:ID or human:UUID.'
  if (!/^\d+$/.test(p.task) || !Number.isSafeInteger(Number(p.task)) || Number(p.task) < 1) return 'Enter one approved task ID.'
  if (!/^\d+$/.test(p.cursor) || !Number.isSafeInteger(Number(p.cursor))) return 'Enter the last reviewed message ID (0 only for an explicitly reviewed empty history).'
  if (p.assignments && p.mode !== 'execute') return 'Assignment listening requires execute mode.'
  if (!p.authorization.trim()) return 'Describe the permitted work and its limits.'
  return ''
}

/** Values are PowerShell literals, never interpolated executable fragments. Local paths and
 * credentials are requested on the target machine rather than stored in the shared board. */
export function workerSetupScript(p: Plan, loginNow = false): string {
  const error = setupError(p)
  if (error) throw new Error(error)
  return `# AgentBoard: separate-account Codex worker. Review before running in PowerShell.
# This configures a private profile and saves a reusable login helper. It does not start a worker or register startup.
$ErrorActionPreference = 'Stop'
$workerScript = Read-Host 'Absolute path to the reviewed installed plugin scripts/worker.py'
$pythonExe = Read-Host 'Absolute path to Python 3.11+ executable'
$codexExe = Read-Host 'Absolute path to Codex executable'
$stateDir = Read-Host 'New private worker state directory (outside the workspace)'
$workspaceDir = Read-Host 'Existing dedicated checkout/worktree for this worker'
$credentialFile = Read-Host 'Private env-file path for this agent (not the token itself)'
$boardOrigin = Read-Host 'Board HTTPS origin (UI/API address, NOT /mcp)'
$boardId = Read-Host 'Stable board identifier agreed with the owner'
$caFile = Read-Host 'Public CA PEM path if needed, otherwise leave empty'
foreach ($file in @($workerScript, $pythonExe, $codexExe, $credentialFile)) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'A required local file is missing.' }
}
if (Test-Path -LiteralPath $stateDir) { throw 'Choose a new state directory; existing worker state must be preserved.' }
$workerArgs = @('configure', '--state-dir', $stateDir, '--workspace', $workspaceDir,
  '--env-file', $credentialFile, '--codex', $codexExe, '--board-url', $boardOrigin,
  '--board-id', $boardId, '--agent', ${literal(p.agent)}, '--project', ${literal(p.project)},
  '--channel', ${literal(p.channel)}, '--sender', ${literal(p.sender)}, '--task', ${literal(p.task)},
  '--cursor', ${literal(p.cursor)}, '--mode', ${literal(p.mode)}, '--authorization', ${literal(p.authorization)},
  '--max-turns', '1', '--lifetime-turn-limit', '1', '--timeout', '300')
${p.assignments ? "$workerArgs += @('--listen-assignments')" : ''}
if ($caFile) { $workerArgs += @('--ca-file', $caFile) }
& $pythonExe $workerScript @workerArgs
if ($LASTEXITCODE -ne 0) { throw 'Configuration failed. Review the local error; do not reset existing state.' }
$configPath = Join-Path $stateDir 'worker.json'
$workerHome = Join-Path $stateDir 'codex-home'
# Pin the isolated home to file storage so a shared OS login store cannot select the interactive account.
$profilePath = Join-Path $workerHome 'config.toml'
$profileText = [IO.File]::ReadAllText($profilePath)
if ($profileText -notmatch '(?m)^cli_auth_credentials_store\\s*=') {
  [IO.File]::WriteAllText($profilePath, 'cli_auth_credentials_store = "file"' + [Environment]::NewLine + $profileText, [Text.UTF8Encoding]::new($false))
}
$loginPath = Join-Path $stateDir 'login-worker.ps1'
$loginScript = @'
$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'worker.json') -Raw | ConvertFrom-Json
$workerHome = Join-Path $PSScriptRoot 'codex-home'
$codexExe = $config.runner.command[0]
if (-not (Test-Path -LiteralPath $codexExe -PathType Leaf)) { throw 'Configured Codex executable is missing.' }
if (-not (Test-Path -LiteralPath (Join-Path $workerHome 'config.toml') -PathType Leaf)) { throw 'Dedicated profile is missing; preserve state and review configuration.' }
$previousHome = $env:CODEX_HOME
try {
  $env:CODEX_HOME = $workerHome
  Write-Host 'Sign in using the SECOND ChatGPT account. Check the account in the browser before confirming.'
  & $codexExe -c 'cli_auth_credentials_store="file"' login
  if ($LASTEXITCODE -ne 0) { throw 'Login did not complete. No worker was started.' }
  & $codexExe -c 'cli_auth_credentials_store="file"' login status
  if ($LASTEXITCODE -ne 0) { throw 'Login verification failed. No worker was started.' }
} finally {
  if ($null -eq $previousHome) { Remove-Item Env:CODEX_HOME -ErrorAction SilentlyContinue }
  else { $env:CODEX_HOME = $previousHome }
}
Write-Host 'Login checked. No worker was started and no allowance report was published.'
'@
[IO.File]::WriteAllText($loginPath, $loginScript, [Text.UTF8Encoding]::new($false))
${loginNow ? '& $loginPath' : "Write-Host 'Account login deferred. Run login-worker.ps1 in this private state directory when ready.'"}
Write-Host ('Reusable login helper: ' + $loginPath)
Write-Host 'Configured only. Verify account, agent identity, work-giver permissions and task scope before starting.'
Write-Host 'In this PowerShell session, inspect with:'
Write-Host '& $pythonExe $workerScript status --config $configPath'
Write-Host 'Read account allowance locally: & $pythonExe $workerScript usage --config $configPath'
Write-Host 'Optionally share sanitized allowance with board administrators: & $pythonExe $workerScript usage --config $configPath --publish'
Write-Host 'When ready, explicitly start one bounded trial (up to 1 hour, one 300-second model turn):'
Write-Host '& $pythonExe $workerScript start --config $configPath --seconds 3600 --execute'
Write-Host 'Optional: keep listening until stopped, with the SAME one-turn lifetime budget:'
Write-Host '& $pythonExe $workerScript start --config $configPath --stay-listening --execute'
Write-Host 'Stop with: & $pythonExe $workerScript stop --config $configPath'
Write-Host 'State and login are private. Inspect saved results and actual changes; model completion is not task acceptance.'
`
}

export function CodexWorkerSetup({ agents, project, expanded, onDirty }: { agents: readonly string[]; project?: string; expanded?: boolean; onDirty?: (dirty: boolean) => void }) {
  const [localOpen, setOpen] = useState(false)
  const open = expanded ?? localOpen
  const [loginNow, setLoginNow] = useState(false)
  const [plan, setPlan] = useState<Plan>({ agent: '', project: project || '', channel: '', sender: '', task: '', cursor: '', authorization: '', mode: 'review' })
  const [baseline] = useState(() => JSON.stringify(plan))
  const [reviewed, setReviewed] = useState(false)
  const [downloaded, setDownloaded] = useState(false)
  useDraftReport(JSON.stringify(plan) !== baseline || reviewed || loginNow, onDirty)
  const change = (key: keyof Plan, value: string) => { setPlan(p => ({ ...p, [key]: value })); setReviewed(false); setDownloaded(false) }
  const error = setupError(plan)
  const download = () => {
    if (error || !reviewed || !agents.includes(plan.agent)) return
    const url = URL.createObjectURL(new Blob([workerSetupScript(plan, loginNow)], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = 'setup-codex-worker.ps1'; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 0); setDownloaded(true)
  }
  return <section id="add-worker-setup" hidden={expanded === false} className="first-agent-guide codex-worker-setup settings-form">
    {expanded === undefined && <button type="button" className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>Set up a Codex background worker</button>}
    {open && <>
      <h2>Use a separate ChatGPT account on this PC</h2>
      <p>This guide prepares a local PowerShell script. It cannot inspect this PC, log in, or start processes from your browser. No passwords or tokens are entered here.</p>
      <label>Assignment intake<select value={plan.assignments ? "enabled" : "disabled"} onChange={e => { setPlan(p => ({ ...p, assignments: e.target.value === "enabled" })); setReviewed(false); setDownloaded(false) }}><option value="disabled">Messages only</option><option value="enabled">New direct assignments (execute mode)</option></select></label>
      <p>Assignment intake uses the approved task ID and existing local turn budget. Existing assignments are skipped on first activation; normal restarts preserve queued assignments. Account allowance is separate from the local turn budget; execution completion still requires human review.</p>
      <h3>1. Prepare its identity and tools</h3>
      <p>Enroll a separate agent using Invite agent or Mint agent. Save its credential privately, install Python 3.11+ and Codex, and use a reviewed AgentBoard plugin containing scripts/worker.py. Prepare a dedicated checkout and a separate private state directory. Keep this account’s work separate from your interactive session.</p>
      <p>The listener handles board coordination through the board API; its model profile does not inherit plugins, MCP servers or hooks. Central MCP does not start this worker.</p>
      <h3>2. Choose one trial task</h3>
      <div className="worker-setup-fields">
        <label>Worker agent<select value={plan.agent} onChange={e => change('agent', e.target.value)}><option value="">Choose the separately enrolled agent</option>{agents.map(a => <option key={a} value={a}>{a}</option>)}</select></label>
        {(['project', 'channel', 'sender', 'task', 'cursor'] as const).map(key => <label key={key}>{({ project: 'Project ID', channel: 'Channel ID', sender: 'Allowed work-giver principal', task: 'Approved task ID', cursor: 'Last reviewed message ID' })[key]}<input value={plan[key]} onChange={e => change(key, e.target.value)} /></label>)}
        <label>Trial mode<select value={plan.mode} onChange={e => change('mode', e.target.value)}><option value="review">Review</option><option value="execute">Execute approved task</option></select></label>
        <label>Permitted work and limits<textarea value={plan.authorization} onChange={e => change('authorization', e.target.value)} placeholder="Review this task and report findings. No deployment or external messages." /></label>
      </div>
      <p>Both the agent’s board work-giver permissions and this local sender list must allow the sender. This form changes neither. Review the message baseline to avoid replaying old requests. A trial permits one model turn, at most 300 seconds, during a one-hour listener run. The optional stay-listening command keeps idle intake running without model calls. It does not replenish the one-turn budget. Usage comes from the signed-in account; approval requests need attention.</p>
      <h3>3. Review and configure locally</h3>
      <label>Account login<select value={loginNow ? 'now' : 'later'} onChange={e => { setLoginNow(e.target.value === 'now'); setReviewed(false); setDownloaded(false) }}><option value="later">Prepare now, sign in later</option><option value="now">Sign in during local setup</option></select></label>
      <p>Setup saves login-worker.ps1 in the private state directory. Run that helper when ready, including after a failed login. It preserves the worker's configuration, inbox and turn budget.</p>
      {error ? <p className="worker-setup-feedback" role="status">{error}</p> : <details><summary>Review setup script</summary><pre>{workerSetupScript(plan, loginNow)}</pre></details>}
      <label className="worker-setup-consent"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} />I reviewed the scope and will sign in with the separate account. Downloading does not start work.</label>
      <button type="button" className="primary" disabled={!!error || !reviewed || !agents.includes(plan.agent)} onClick={download}>Download setup script</button>
      {downloaded && <p className="settings-feedback" role="status">Script downloaded. Setup and account login have not been verified by the board.</p>}
      <h3>4. Sign in, then start deliberately</h3>
      <p>Run the reviewed script in PowerShell on this PC. It asks for local paths and prepares a fresh profile. Login opens only if you selected it; otherwise run the saved login-worker.ps1 later. Check that the browser signs into your second account. It then prints Status, Start and Stop commands; run Start only after verifying identity and permissions. Nothing is installed at Windows startup.</p>
      <p>Review local worker.log, saved results and the actual diff after the trial. A recent board token request does not prove this worker is running. If setup fails after creating state, inspect it instead of deleting it or rerunning against the same directory.</p>
    </>}
  </section>
}
