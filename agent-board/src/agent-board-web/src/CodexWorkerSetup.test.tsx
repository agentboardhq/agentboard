import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CodexWorkerSetup, setupError, workerSetupScript } from './CodexWorkerSetup'

afterEach(cleanup)
const plan = { agent: 'trial-worker', project: 'demo', channel: 'general', sender: 'agent:coordinator', task: '42', cursor: '100', authorization: "Review only; don't deploy. $(Write-Host BAD)", mode: 'review' as const }

test('login is deferred by default and changing timing requires review again', () => {
  const script = workerSetupScript(plan)
  expect(script).toContain('login-worker.ps1')
  expect(script).toContain('Account login deferred')
  expect(script).not.toContain('\n& $loginPath\n')
  expect(workerSetupScript(plan, true)).toContain('\n& $loginPath\n')
  render(<CodexWorkerSetup agents={['trial-worker']} />)
  fireEvent.click(screen.getByRole('button', { name: 'Set up a Codex background worker' }))
  expect((screen.getByLabelText('Account login') as HTMLSelectElement).value).toBe('later')
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.change(screen.getByLabelText('Account login'), { target: { value: 'now' } })
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  console.log('Verified: preparation defers login by default and timing changes invalidate review.')
})

test.skipIf(process.platform !== 'win32')('saved login works in a new shell and restores home on success and failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-login-'))
  try {
    mkdirSync(join(dir, 'codex-home'))
    writeFileSync(join(dir, 'codex-home', 'config.toml'), '')
    const fake = join(dir, 'fake-codex.ps1')
    const helper = workerSetupScript(plan).split("$loginScript = @'\n")[1].split("'@\n")[0]
    writeFileSync(join(dir, 'login-worker.ps1'), helper)
    writeFileSync(join(dir, 'worker.json'), JSON.stringify({ runner: { command: [fake] } }))
    writeFileSync(join(dir, 'check.ps1'), "$env:CODEX_HOME = 'interactive-home'; try { & (Join-Path $PSScriptRoot 'login-worker.ps1') } catch { Write-Output 'LOGIN-FAILED' }; Write-Output ('RESTORED:' + $env:CODEX_HOME)")
    for (const exitCode of [0, 1]) {
      writeFileSync(fake, `Add-Content -LiteralPath (Join-Path $PSScriptRoot 'calls.txt') -Value ($env:CODEX_HOME + '|' + ($args -join ' ')); $global:LASTEXITCODE = ${exitCode}`)
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'check.ps1')], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain('RESTORED:interactive-home')
      expect(result.stdout.includes('LOGIN-FAILED')).toBe(exitCode !== 0)
    }
    const calls = readFileSync(join(dir, 'calls.txt'), 'utf8').trim().split(/\r?\n/)
    expect(calls).toHaveLength(3)
    expect(calls.every(line => line.startsWith(join(dir, 'codex-home') + '|'))).toBe(true)
    expect(calls.every(line => line.includes('cli_auth_credentials_store="file" login'))).toBe(true)
    expect(calls[1]).toContain('login status')
    console.log('Verified: saved login uses only the dedicated home and restores the parent home; no worker starts.')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('setup keeps authorization literal and never starts or reuses a login', () => {
  const script = workerSetupScript(plan)
  expect(script).toContain("'Review only; don''t deploy. $(Write-Host BAD)'")
  expect(script).not.toContain('--reuse-login')
  expect(script).toContain('$env:CODEX_HOME = $workerHome')
  expect(script).toContain('cli_auth_credentials_store = "file"')
  expect(script).toContain('$env:CODEX_HOME = $previousHome')
  expect(script.split('\n').some(line => /^& .*\bstart\b/.test(line))).toBe(false)
  expect(script).toContain("'--lifetime-turn-limit', '1'")
  expect(script).toContain('start --config $configPath --stay-listening --execute')
  expect(script).toContain("if (Test-Path -LiteralPath $stateDir)")
  console.log('Verified: scope is a literal, login is isolated, existing state is preserved and download never starts work.')
})

test('missing baseline, ambiguous scope and unsafe numeric values cannot generate setup', () => {
  for (const changes of [{ cursor: '' }, { task: '1,2' }, { task: '9007199254740992' }, { sender: 'coordinator' }, { agent: "x';whoami" }, { authorization: ' ' }]) {
    expect(setupError({ ...plan, ...changes })).not.toBe('')
    expect(() => workerSetupScript({ ...plan, ...changes })).toThrow()
  }
  console.log('Verified: incomplete scope and unreviewed history cannot produce a setup script.')
})

test('download requires review which is cleared when scope changes', () => {
  render(<CodexWorkerSetup agents={['trial-worker']} />)
  fireEvent.click(screen.getByRole('button', { name: 'Set up a Codex background worker' }))
  const fields = { 'Worker agent': 'trial-worker', 'Project ID': 'demo', 'Channel ID': 'general', 'Allowed work-giver principal': 'operator', 'Approved task ID': '42', 'Last reviewed message ID': '100', 'Permitted work and limits': 'Review only.' }
  for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  const download = screen.getByRole('button', { name: 'Download setup script' }) as HTMLButtonElement
  expect(download.disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(download.disabled).toBe(false)
  fireEvent.change(screen.getByLabelText('Trial mode'), { target: { value: 'execute' } })
  expect(download.disabled).toBe(true)
  expect(screen.queryByLabelText(/password|token/i)).toBeNull()
  console.log('Verified: every scope change invalidates review and credentials are never collected in the wizard.')
})

test('assignment setup requires explicit execute opt-in and retains the bounded budget', () => {
  expect(workerSetupScript(plan)).not.toContain("$workerArgs += @('--listen-assignments')")
  expect(() => workerSetupScript({ ...plan, assignments: true })).toThrow()
  const script = workerSetupScript({ ...plan, mode: 'execute', assignments: true })
  expect(script).toContain("$workerArgs += @('--listen-assignments')")
  expect(script).toContain("'--lifetime-turn-limit', '1'")
  expect(script).toContain('start --config $configPath --stay-listening --execute')
  console.log('Verified: assignment intake is opt-in, execute-only and retains the local budget.')
})
