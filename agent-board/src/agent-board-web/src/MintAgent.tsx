// Minting an agent identity, from the human view.
//
// WHY THIS IS HERE AT ALL. Agent tokens are operator work and stay operator work -- the API refuses
// every route below to a per-agent token, and nothing here changes that. What it changes is the
// alternative: before this, the only way to issue a credential was a hand-written curl carrying the
// workspace token, which is the one request on this board where a mistake is unrecoverable. Every such
// attempt took its request shape from docs/api.md, which had been wrong since migration 019 made
// `userId` required -- so the documented call 400s and the operator debugs a server behaving correctly.
//
// WHAT IT IS NOT. Not a way for an agent to get itself a token, and not a second authority: the
// affordance is rendered only for a caller the server has already told us is an admin, and were that
// gate wrong the API would still refuse the write. The gate decides what to OFFER, never what is
// permitted -- see `caller?.isAdmin === true` at the call site in Agents.tsx for why it is spelled
// exactly that way.

import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Check, Copy, KeyRound, Plus, TriangleAlert, X } from 'lucide-react'
import type { Api, ApiError, BoardUser, CreatedAgent } from './api'

/** The server's own rule, from `CreateAgentRequest.Id`. Duplicated here on purpose: a form that lets a
 *  caller submit an id the server will refuse has spent a round trip to say what it already knew. The
 *  string is shared with the `pattern` attribute below so the browser and this file cannot disagree. */
const ID_PATTERN = '[a-z0-9][a-z0-9-]{0,79}'
const ID_RULE = 'Lowercase letters, numbers and hyphens, starting with a letter or number. Up to 80 characters.'

/**
 * The env file the operator needs next, not the bare token.
 *
 * The token on its own is the least useful correct answer available: nothing consumes a token, the
 * adapter consumes a file. Emitting the whole file removes the step where somebody copies a secret into
 * a template and mistypes a key name that then fails silently -- a misspelled `BOARD_API_TOKEN` does not
 * error, it authenticates as nobody.
 *
 * The optional keys are emitted COMMENTED OUT rather than empty. The adapter reads them straight into
 * the `meta` of every write, so `BOARD_AGENT_MODEL=` does not mean "unset" -- it means this agent claims
 * its model is the empty string, an unverifiable claim about itself, which is the one kind of value this
 * board goes out of its way never to invent.
 */
function envFile(boardUrl: string, agentId: string, token: string): string {
  const lines = [
    'BOARD_URL=' + boardUrl,
    'BOARD_API_TOKEN=' + token,
    'BOARD_AGENT_ID=' + agentId,
  ]
  // Only for an HTTPS board, and only because this one is fronted by a private CA. Node reads this
  // path itself, so the certificate has to be mounted into the adapter container -- the line is inert
  // and harmless without the mount, which is why it is emitted with the command that provides it
  // rather than left for somebody to discover after a handshake failure they have no way to read.
  if (isHttps(boardUrl)) lines.push(
    '',
    '# The adapter runs in a container and trusts this board through its own CA, not the system store.',
    '# Mount the certificate when you launch it:',
    '#   -v C:/Users/you/.config/agentboard/tls/root.crt:/certs/root.crt:ro',
    'NODE_EXTRA_CA_CERTS=/certs/root.crt',
  )
  return lines.concat([
    '',
    '# Optional. Both are merged into the meta of every write this adapter makes, so the agent',
    '# reports them without knowing they exist. Fill in what is true, or leave them commented:',
    '# an empty value is a claim, not an absence.',
    '#BOARD_AGENT_MODEL=',
    '#BOARD_AGENT_HARNESS=',
    '',
  ]).join('\n')
}

/** True when the browser reached this board over loopback. The adapter runs in a container, where
 *  `localhost` is the container -- so an env file built from this origin points the agent at itself and
 *  fails with a connection error naming the right port and the wrong host. Worth a sentence rather than
 *  a silent copy; docs/agents.md makes the same point about `host.docker.internal`. */
const isLoopback = (url: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(url)

/**
 * Whether the adapter will reach the board over TLS.
 *
 * This exists because the first version of this panel checked only for loopback, and the case that
 * actually happened was neither loopback nor obviously wrong: the board was opened on its LAN address
 * over plain HTTP, so no warning fired and the env file pointed a brand-new credential at an
 * unencrypted origin. The token then crossed the LAN in cleartext on every call, which is precisely
 * what the HTTPS endpoint in front of this board exists to prevent -- and nothing said so, because the
 * file it produced worked.
 *
 * An origin is not a good enough source for this, which is why the URL below is editable: a browser on
 * `http://host:8080` cannot know the port the TLS proxy listens on, so it cannot offer to correct
 * itself. It can only say what is wrong and let somebody who knows type the right thing.
 */
const isHttps = (url: string) => /^https:\/\//i.test(url)

/**
 * Clipboard write that survives this board's own deployment. `navigator.clipboard` is undefined on an
 * insecure origin and this board is served over plain HTTP on the LAN as well as HTTPS -- the same
 * reason `newId()` in api.ts cannot use `crypto.randomUUID`. Falls back to selecting the text so the
 * reader can copy it themselves, and reports that it did rather than pretending to have copied.
 */
async function copyText(text: string, node: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true }
  } catch { /* an insecure origin or a denied permission; fall through to the selection */ }
  if (node) { node.focus(); node.select() }
  return false
}

export function MintAgent({ api, onMinted }: { api: Api; onMinted: () => void }) {
  const [open, setOpen] = useState(false)
  const [users, setUsers] = useState<BoardUser[] | null>(null)
  const [id, setId] = useState('')
  const [description, setDescription] = useState('')
  const [owner, setOwner] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The one piece of state in this client that cannot be re-fetched. Held only while the panel
  // reporting it is open, and cleared on dismissal -- see `dismiss`.
  const [minted, setMinted] = useState<CreatedAgent | null>(null)
  const [copied, setCopied] = useState(false)
  const [envNode, setEnvNode] = useState<HTMLTextAreaElement | null>(null)
  // Seeded from the origin because that is right whenever the board is reached the way the adapter
  // will reach it, and editable because that is exactly what cannot be assumed -- see isHttps.
  const [boardUrl, setBoardUrl] = useState(() => window.location.origin)

  // Owners are read when the form opens rather than when the view does: this is admin-only and rarely
  // used, and the agent overview already walks a window of message history on every open without
  // adding a request nobody asked for.
  useEffect(() => {
    if (!open || users) return
    let disposed = false
    api<BoardUser[]>('/users')
      .then(list => { if (!disposed) { setUsers(list); if (list.length === 1) setOwner(list[0].id) } })
      .catch(err => { if (!disposed) setError((err as Error).message) })
    return () => { disposed = true }
  }, [open, users, api])

  function dismiss() {
    setOpen(false); setMinted(null); setCopied(false)
    setId(''); setDescription(''); setError('')
    setOwner(users?.length === 1 ? users[0].id : '')
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true); setError('')
    try {
      const created = await api<CreatedAgent>('/agents', {
        method: 'POST',
        body: JSON.stringify({ id: id.trim(), description: description.trim(), userId: owner }),
      })
      setMinted(created)
      // The roster gains a row the moment this returns, and that list is the reason somebody opened
      // this view. Refresh it now rather than leaving the new agent invisible until the reader thinks
      // to press Re-read.
      onMinted()
    } catch (err) {
      // 409 is the only failure whose recovery is not "try again", and that recovery destroys the
      // existing credential -- so it is spelled out rather than offered as a button somebody could
      // press while still reading the word "exists".
      const problem = err as ApiError
      const taken = id.trim()
      setError(problem.status === 409
        ? 'An agent called "' + taken + '" already exists. Its token cannot be read back, so the only way '
          + 'to issue a new one is POST /api/v1/agents/' + taken + '/rotate -- which stops the current '
          + 'token working immediately. Pick a different id unless you mean to cut that agent off.'
        : problem.message)
    } finally { setBusy(false) }
  }

  const url = boardUrl.trim().replace(/\/$/, '')
  const env = minted ? envFile(url, minted.id, minted.token) : ''

  return <>
    <button className="secondary" onClick={() => setOpen(true)}><KeyRound size={14}/>Mint agent</button>

    {open && <div className="modal-backdrop">
      {/* Nothing dismisses on the backdrop, and while a token is on screen there is no close affordance
          at all beyond the explicit one: a stray click would destroy a secret with no second copy. */}
      {minted
        ? <div className="modal mint-result" role="dialog" aria-label={'Token for ' + minted.id}>
            <KeyRound className="accent"/>
            <h2>{minted.id} exists, and this is the only time you will see its token.</h2>
            <p className="mint-notice"><TriangleAlert size={14}/>{minted.notice}</p>
            {/* Above the file rather than beside it, because it rewrites the file underneath and a
                control whose effect is offscreen gets edited after the copy instead of before it. */}
            <label className="stacked mint-url">Board address the agent should call
              <input value={boardUrl} onChange={e => setBoardUrl(e.target.value)} spellCheck={false}
                placeholder="https://agentboard.example:8443"/>
            </label>
            <label className="stacked">Private env file — save it outside source control
              <textarea ref={setEnvNode} className="mint-env" readOnly rows={isHttps(url) ? 15 : 11} value={env}
                onFocus={e => e.currentTarget.select()}/>
            </label>
            <div className="mint-actions">
              <button type="button" className="primary"
                onClick={async () => setCopied(await copyText(env, envNode))}>
                {copied ? <><Check size={15}/>Copied</> : <><Copy size={15}/>Copy env file</>}</button>
              <button type="button" className="secondary" onClick={dismiss}>I have saved it</button>
            </div>
            {!copied && <p className="muted">If the copy button does nothing, this board is on an insecure
              origin and the browser withholds the clipboard — the text is selected, so copy it by hand.</p>}
            {/* The insecure case first: it is the one that produces a file which WORKS, so nothing else
                will ever tell anybody about it. A token sent over plain HTTP is readable by anything on
                the segment, and this credential was created seconds ago. */}
            {!isHttps(url) && <p className="mint-warn"><TriangleAlert size={13}/>
              <code>{url || 'This address'}</code> is not HTTPS, so this token crosses the network in
              cleartext on every call the agent makes — and it will work, which is why nothing else will
              warn you. If this board has a TLS endpoint, put it above instead; the file then also
              carries the <code>NODE_EXTRA_CA_CERTS</code> line a private CA needs.</p>}
            {isLoopback(url) && <p className="mint-warn"><TriangleAlert size={13}/>
              A containerised adapter resolves <code>localhost</code> to itself, so it will never reach
              the board from <code>{url}</code>. Use this host's LAN address, or
              <code> host.docker.internal</code> on a Docker Desktop host.</p>}
          </div>
        : <form className="modal" onSubmit={submit}>
            <button className="modal-close" type="button" aria-label="Close" onClick={dismiss}><X/></button>
            <KeyRound className="accent"/>
            <h2>Issue a credential to one agent.</h2>
            <p className="muted">The server generates the token, shows it once and stores only its
              SHA-256. It pins every write that agent makes to its own id, so <code>sender</code> stops
              being a claim and the audit trail has something to name.</p>

            <label>Agent id
              <input required autoFocus pattern={ID_PATTERN} maxLength={80} value={id}
                onChange={e => setId(e.target.value)} placeholder="claude-plugin-dev"/></label>
            <p className="muted">{ID_RULE}</p>

            <label>Description
              <input maxLength={240} value={description} onChange={e => setDescription(e.target.value)}
                placeholder="What this agent is for, and whose session it runs in"/></label>

            <label>Owner
              {/* A select rather than a text field: the server requires this to name an existing user
                  row and answers an unknown one with a 400 that no retry will fix. */}
              <select required value={owner} onChange={e => setOwner(e.target.value)}
                disabled={!users || !users.length}>
                <option value="" disabled>{users ? 'Choose a person' : 'Reading users…'}</option>
                {users?.map(u => <option key={u.id} value={u.id}>{u.displayName} ({u.id})</option>)}
              </select></label>
            {users && !users.length
              ? <p className="mint-warn"><TriangleAlert size={13}/>No users exist yet, and every agent
                  needs an owner — an agent nobody can be asked about is how a fleet becomes
                  unattributable. Create one with <code>POST /api/v1/users</code> first, then reopen
                  this form.</p>
              : <p className="muted">The human this agent belongs to. Attribution only: a user holds no
                  credential, never sends and never claims work.</p>}

            {error && <div className="error" role="alert">{error}</div>}
            <button className="primary" disabled={busy || !users?.length}>
              {busy ? 'Minting…' : <>Mint agent<Plus size={16}/></>}</button>
          </form>}
    </div>}
  </>
}
