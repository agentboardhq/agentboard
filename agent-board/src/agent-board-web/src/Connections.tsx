import './SettingsForm.css'
import {PageHeader} from './PageHeader'
import { useEffect, useState } from 'react'
import type { Api } from './api'
import { newId } from './api'
import { useDraftReport } from './useDraftReport'
import './Connections.css'

type Grant = { agent: string; actions: string[]; resources: string[] }
export type Connection = {
  id: string; name: string; provider: string; tenant: string; project: string; bridgeAgent: string
  credentialRef: string; resources: string[]; grants: Grant[]
  state: 'configured' | 'paused' | 'revoked'; version: number; updatedAt: string; adapterStatus: string
}
type Draft = Omit<Connection, 'version' | 'updatedAt' | 'adapterStatus'>
const fresh = (): Draft => ({ id: newId(), name: '', provider: 'slack', tenant: '', project: '',
  bridgeAgent: '', credentialRef: '', resources: [], grants: [], state: 'configured' })
const providers = ['slack', 'jira', 'teamwork', 'github', 'figma', 'canva', 'email']
const actions = ['read', 'create', 'update', 'delete']
const lines = (s: string) => s.split(/[\n,]/).map(x => x.trim()).filter(Boolean)

export function Connections({ api, isAdmin, dedicatedProject, onDirty }: { api: Api; isAdmin: boolean; dedicatedProject?: string; onDirty?:(dirty:boolean)=>void }) {
  const [rows, setRows] = useState<Connection[]>([])
  const [draft, setDraft] = useState<Draft>(() => ({...fresh(), project: dedicatedProject ?? ''}))
  const [version, setVersion] = useState(0)
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([])
  const [agents, setAgents] = useState<{ id: string }[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [readError, setReadError] = useState('')
  const [initialError, setInitialError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [cursor, setCursor] = useState<string | null>(null)
  const [resourceText, setResourceText] = useState('')
  const [baseline, setBaseline] = useState(()=>JSON.stringify({draft,resourceText:''}))
  const dirty=JSON.stringify({draft,resourceText})!==baseline
  // Retain pending saves as well as edited fields: a hidden editor still owns its server receipt.
  useDraftReport(dirty||busy,onDirty)
  function replaceDraft(next:Draft, resources:string) {
    setDraft(next);setResourceText(resources);setBaseline(JSON.stringify({draft:next,resourceText:resources}))
  }
  function mayReplace(){return !busy&&(!dirty||window.confirm('Discard unsaved connection settings?'))}

  async function reload(after?: string) {
    setReadError('')
    const page = await api<{items: Connection[]; hasMore: boolean; nextCursor: string}>('/connections?limit=100' + (after ? '&afterId=' + encodeURIComponent(after) : ''))
    setRows(previous => after ? [...previous, ...page.items] : page.items)
    setCursor(page.hasMore ? page.nextCursor : null)
  }
  useEffect(() => {
    if (!isAdmin) return
    let current = true
    // A token switch must not leave the previous operator's account settings in view.
    setRows([]); replaceDraft({...fresh(), project: dedicatedProject ?? ''},''); setVersion(0); setLoading(true); setError(''); setReadError(''); setInitialError(false); setNotice(''); setCursor(null); setProjects([]); setAgents([])
    Promise.all([
      api<{items: Connection[]; hasMore: boolean; nextCursor: string}>('/connections?limit=100'),
      api<{items: {id: string; name: string}[]}>('/projects'),
      api<{agents: {id: string}[]}>('/roster'),
    ]).then(([page, projectList, roster]) => {
      if (!current) return
      setRows(page.items); setCursor(page.hasMore ? page.nextCursor : null)
      setProjects(projectList.items); setAgents(roster.agents)
    }).catch(e => { if (current) { setReadError(String(e.message || e)); setInitialError(true) } })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [api, isAdmin, dedicatedProject, retry])
  if (!isAdmin) return <section className="connections settings-page settings-form"><PageHeader scope="SHARED ACROSS THE BOARD" title="Connections">Connection settings require workspace administration. Agents receive only their own explicit permissions.</PageHeader></section>
  function edit(row: Connection, acknowledged=false) {
    if(!acknowledged&&!mayReplace())return
    replaceDraft({...row, grants: row.grants.map(g => ({...g, actions: [...g.actions], resources: [...g.resources]}))},row.resources.join('\n'))
    setVersion(row.version); setError(''); setNotice('')
  }
  function reset() { if(!mayReplace())return; replaceDraft({...fresh(), project: dedicatedProject ?? ''},''); setVersion(0); setError(''); setNotice('') }
  function grant(index: number, change: Partial<Grant>) {
    setDraft(previous => ({...previous, grants: previous.grants.map((g, i) => i === index ? {...g, ...change} : g)}))
  }
  async function save() {
    setBusy(true); setError(''); setNotice('')
    // Explicit fields: a loaded row also contains server-owned fields, which the API deliberately rejects.
    const payload = { id: draft.id, name: draft.name, provider: draft.provider, tenant: draft.tenant,
      project: draft.project, bridgeAgent: draft.bridgeAgent, credentialRef: draft.credentialRef,
      resources: lines(resourceText), grants: draft.grants, state: draft.state, expectedVersion: version }
    try {
      const row = await api<Connection>(version ? '/connections/' + draft.id : '/connections',
        { method: version ? 'PUT' : 'POST', body: JSON.stringify(payload) })
      edit(row,true)
      setNotice('Settings saved. Provider execution is not enabled.')
      try { await reload() } catch { setReadError('Settings were saved, but the account list could not refresh. Refresh accounts to retrieve the current list.') }
    } catch (e) { setError(String((e as Error).message || e)) }
    finally { setBusy(false) }
  }
  return <section className="connections settings-page settings-form">
    <PageHeader scope="SHARED ACROSS THE BOARD" title="Connections" actions={<button className="secondary" disabled={busy || loading || initialError} onClick={reset}>New connection</button>}>Choose which agents may use each account, and exactly what they may do.</PageHeader>
    <p className="connection-note">Configuration only · Provider adapters are not installed yet. Saving settings does not read mail, create tickets or contact external services.</p>
    {error && <p className="settings-feedback" role="alert">{error}</p>}
    {readError && <p className="settings-feedback" role="alert">{readError}{initialError && <> <button className="secondary" disabled={loading} onClick={()=>setRetry(value=>value+1)}>Retry connection settings</button></>}</p>}
    {notice && <p className="settings-feedback" role="status">{notice}</p>}
    <div className="connection-layout"><div>
      <h2>Accounts</h2>
      {loading ? <p>Loading connections…</p> : !initialError && !readError && rows.length === 0 ? <p>No connections configured.</p> : null}
      {rows.map(row => <button disabled={busy} className={'connection-card ' + (row.id === draft.id ? 'selected' : '')} key={row.id} onClick={() => edit(row)}>
        <strong>{row.name}</strong><span>{row.provider} · {row.tenant}</span>
        <span>{row.state} · Adapter not installed</span><small>{row.project} · {row.grants.length} agent grants</small>
      </button>)}
      {cursor && <button className="secondary" disabled={busy || loading || initialError} onClick={() => { setBusy(true); reload(cursor).catch(e => setReadError(e.message)).finally(() => setBusy(false)) }}>Load more accounts</button>}
      <button className="secondary" disabled={busy || loading || initialError} onClick={() => { setBusy(true); reload().catch(e => setReadError(e.message)).finally(() => setBusy(false)) }}>Refresh accounts</button>
    </div>
    <form onSubmit={e => { e.preventDefault(); void save() }}>
      <h2>{version ? 'Edit connection' : 'New connection'}</h2>
      <fieldset disabled={busy || loading || initialError}>
        <label>Name<input required maxLength={160} value={draft.name} onChange={e => setDraft({...draft, name: e.target.value})}/></label>
        <div className="connection-fields">
          <label>Provider<select disabled={version > 0} value={draft.provider} onChange={e => setDraft({...draft, provider: e.target.value})}>{providers.map(p => <option key={p}>{p}</option>)}</select></label>
          <label>Account / tenant ID<input required maxLength={200} disabled={version > 0} value={draft.tenant} onChange={e => setDraft({...draft, tenant: e.target.value})}/></label>
          <label>Board project<select required disabled={version > 0 || !!dedicatedProject} value={draft.project} onChange={e => setDraft({...draft, project: e.target.value})}><option value="">Select project</option>{projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select></label>
          <label>Bridge agent<select required disabled={version > 0} value={draft.bridgeAgent} onChange={e => setDraft({...draft, bridgeAgent: e.target.value})}><option value="">Select bridge</option>{draft.bridgeAgent && !agents.some(a => a.id === draft.bridgeAgent) && <option value={draft.bridgeAgent}>{draft.bridgeAgent} (unavailable)</option>}{agents.map(a => <option key={a.id}>{a.id}</option>)}</select></label>
        </div>
        {version > 0 && <p>Create a new connection to change its provider, tenant, project or bridge identity.</p>}
        <label>Credential alias<input required pattern="[a-z][a-z0-9-]{0,79}" value={draft.credentialRef} onChange={e => setDraft({...draft, credentialRef: e.target.value})}/></label>
        <small>A name for an operator-managed secret, such as slack-team-a. Never paste a token or password here. Secret resolution is not installed yet.</small>
        <label>Allowed resource IDs<textarea required rows={3} placeholder="One project or channel ID per line" value={resourceText} onChange={e => setResourceText(e.target.value)}/></label>
        <label>State<select value={draft.state} onChange={e => setDraft({...draft, state: e.target.value as Draft['state']})}>
          <option value="configured">Configured (awaiting adapter)</option><option value="paused">Paused</option><option value="revoked">Revoked locally</option>
        </select></label>
        <small>Local revocation stops permission eligibility. Revoke the provider credential separately in that provider.</small>
        <h3>Agent permissions</h3><p>Default: no access. Grants apply only to the selected resources. Pausing or revoking disables every grant.</p>
        {draft.grants.map((g, i) => <fieldset className="connection-grant" key={i}><legend>Grant {i + 1}</legend>
          <label>Agent<select required value={g.agent} onChange={e => grant(i, {agent: e.target.value})}><option value="">Select agent</option>{g.agent && !agents.some(a => a.id === g.agent) && <option value={g.agent}>{g.agent} (unavailable)</option>}{agents.map(a => <option key={a.id}>{a.id}</option>)}</select></label>
          <div className="connection-actions">{actions.map(a => <label key={a}><input type="checkbox" checked={g.actions.includes(a)} onChange={e => grant(i, {actions: e.target.checked ? [...g.actions, a] : g.actions.filter(x => x !== a)})}/>{a} tasks</label>)}</div>
          <label>Resource IDs for this agent<input required value={g.resources.join(', ')} onChange={e => grant(i, {resources: e.target.value.split(',').map(x => x.trim())})}/></label>
          <small>Comma-separated subset of the connection’s allowed resource IDs.</small>
          <button className="secondary danger" type="button" onClick={() => setDraft({...draft, grants: draft.grants.filter((_, n) => n !== i)})}>Remove grant {i + 1}</button>
        </fieldset>)}
        <button className="secondary" type="button" disabled={draft.grants.length >= 100} onClick={() => setDraft({...draft, grants: [...draft.grants, {agent: '', actions: ['read'], resources: lines(resourceText)}]})}>Add agent permission</button>
        <div className="connection-save"><button className="primary" type="submit">{busy ? 'Saving…' : 'Save settings'}</button></div>
      </fieldset>
    </form></div>
  </section>
}
