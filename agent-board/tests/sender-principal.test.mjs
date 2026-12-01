// The sender principal and per-agent work givers (#492), in SINGLE-USER MODE: who a write is FROM, and
// whether that author may give the reading agent work, on a board with no named admin yet -- the live
// board's state today (^929). The failures guarded here are the quiet ones: a workspace token that can still
// pass as someone else by choosing a label; an old row that gives work because nobody recorded who wrote
// it; a revocation that only applies to messages sent after it; a source-wide flag that beats a target's
// explicit "no"; and an agent -- or a generic agent route -- that can widen its own policy.
//
// It runs on its own FRESH board (fresh-board.mjs), not in the shared suite: single-user mode ends at a
// board's first named admin, which any account-making test elsewhere would bring about.
// account-bootstrap.test.mjs, run next on the same fresh board, performs that switch and tests what follows
// it, including everything here that needs a human. Nothing in this file creates an account.
//
// Every assertion reads rows this test created, including an explicit pre-principal fixture. Startup
// documentation is no longer a database fixture and may change independently of authorization tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execute = promisify(execFile)
import { admin as operatorClient, newAgent, suiteOwner, uid, waitForReady } from './helpers.mjs'

const operator = operatorClient()

async function setup(prefix) {
  await waitForReady()
  const channel = `${prefix}-${uid()}`
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const post = (client, extra) => client.expect(201, '/messages', 'POST',
    // `sender` is required in the body even where the token pins it; 'label' is what an agent's token overrides.
    { channel, sender: 'label', body: 'work for you ' + uid(), clientMessageId: randomUUID(), ...extra })
  // What `reader` sees for one message: the board's answer to "may its author give ME work".
  const seen = async (reader, message) => (await reader.get(`/messages/${message.id}`))
  return { channel, post, seen }
}

const allow = (agent, principal, allowed = true) =>
  operator.expect(200, `/agents/${agent.id}/work-givers`, 'PUT', { principal, allowed })

/// THE PRINCIPAL IS THE CREDENTIAL. A label is what the writer claimed, and stays as it was; the
/// principal beside it is what the server saw, and no request body can set it.
test('a message records who wrote it from the credential, whatever sender label it claims', async () => {
  const { post } = await setup('principal-label')
  const target = await newAgent(operator, 'principal-target')
  const claimed = 'human:' + randomUUID()
  const forged = await post(operator, { sender: claimed, recipient: target.id, principal: claimed })
  assert.equal(forged.sender, claimed, 'the label the workspace token chose is kept as the claim it is')
  assert.equal(forged.principal, 'operator', 'but the workspace token is the operator, never a human')
  const posing = await post(operator, { sender: target.id })
  assert.equal(posing.principal, 'operator', 'nor an agent, whichever agent id it writes as its label')
  const byAgent = await post(target.api, { sender: 'someone-else', principal: 'operator' })
  assert.equal(byAgent.principal, 'agent:' + target.id)
  console.log('Verified: workspace token -> operator whatever label or body principal it sends; an agent -> its own principal.')
})

/// A ROW FROM BEFORE THIS RECORDED NOTHING, and is not guessed: it never gives work.
test('a message written before principals were recorded has none, and never gives work', async () => {
  await waitForReady()
  const reader = await newAgent(operator, 'principal-history')
  await allow(reader, 'operator')
  const { channel } = await setup('principal-legacy')
  // All interpolated values originate here (UUID/channel uid), never from board content. The fixture
  // explicitly omits principal, reproducing the old row without depending on a prose seed migration.
  const { stdout } = await execute('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c',
    `INSERT INTO messages(channel,sender,body,kind,client_message_id) VALUES ('${channel}', 'legacy-fixture', 'Before principal recording', 'message', '${randomUUID()}') RETURNING id`])
  const id = stdout.trim().split('\n')[0]
  assert.match(id, /^\d+$/)
  const seed = await reader.api.get(`/messages/${id}`)
  assert.equal(seed.sender, 'legacy-fixture')
  assert.equal(seed.principal, null)
  assert.equal(seed.givesWork, false, 'not even for an agent that allows the operator')
  console.log('Verified: a pre-047 row reads principal null and givesWork false.')
})

/// THE RULE, IN ITS ORDER: revoked source, then the target's explicit row, then the source's flag, then no.
/// Every step is re-read on an EXISTING message, because the answer is computed at read time and a
/// revocation that only applied to new messages would leave every queued one still giving work.
test('givesWork follows the target policy at read time, in precedence order, for messages already sent', async () => {
  const { post, seen } = await setup('principal-rule')
  const source = await newAgent(operator, 'principal-source')
  const target = await newAgent(operator, 'principal-reader')
  const message = await post(source.api, { recipient: target.id })
  const gives = async () => (await seen(target.api, message)).givesWork

  assert.equal(await gives(), false, 'no entry and no flag: no')
  await allow(target, 'agent:' + source.id)
  assert.equal(await gives(), true, 'an explicit allow on the target')
  await allow(target, 'agent:' + source.id, false)
  assert.equal(await gives(), false, 'an explicit deny on the target')
  await operator.expect(200, `/agents/${source.id}/gives-work-to-agents`, 'PUT', { enabled: true })
  assert.equal(await gives(), false, "the source's flag never beats the target's explicit no")
  await operator.expect(200, `/agents/${target.id}/work-givers/${encodeURIComponent('agent:' + source.id)}`, 'DELETE')
  assert.equal(await gives(), true, 'with no row, the flag decides')
  assert.equal((await seen(source.api, message)).givesWork, false, 'and never makes an agent its own work giver')
  await operator.expect(200, `/agents/${source.id}/gives-work-to-agents`, 'PUT', { enabled: false })
  assert.equal(await gives(), false, 'turning the flag off revokes at once, for a message already sent')
  await allow(target, 'agent:' + source.id)
  await operator.expect(204, `/agents/${source.id}`, 'DELETE')
  assert.equal(await gives(), false, 'a revoked source gives no work, whatever the list says')
  assert.equal((await seen(operator, message)).givesWork, null, 'and a reader that is not an agent is not asked')
  console.log('Verified: revoked > explicit row > flag > no, re-read on the same message after each change.')
})

/// THE OPERATOR GIVES WORK ONLY WHERE IT IS EXPLICITLY ALLOWED -- single-user mode's whole trust choice.
test('a workspace-token message gives work only to an agent that explicitly allows the operator', async () => {
  const { post, seen } = await setup('principal-operator')
  const target = await newAgent(operator, 'principal-woken')
  const message = await post(operator, { sender: 'human:' + randomUUID(), recipient: target.id })
  assert.equal((await seen(target.api, message)).givesWork, false, 'whatever human it claims to be')
  await allow(target, 'operator')
  assert.equal((await seen(target.api, message)).givesWork, true, 'allowing the operator is an explicit choice, and then it does')
  console.log('Verified: an operator message gives work only once the target allows the operator.')
})

/// WHO ADMINISTERS: in single-user mode the operator, and never an agent -- not for its own list, not for
/// its own reach. (That a human session cannot either, before bootstrap, would need an account; and
/// creating one is the bootstrap. account-bootstrap.test.mjs covers who administers after it.)
test('in single-user mode the operator changes policy, and no agent can widen its own', async () => {
  await waitForReady()
  const agent = await newAgent(operator, 'principal-self')
  const other = await newAgent(operator, 'principal-other')
  const entry = { principal: 'agent:' + other.id, allowed: true }
  await agent.api.expect(403, `/agents/${agent.id}/work-givers`, 'PUT', entry)
  await agent.api.expect(403, `/agents/${agent.id}/gives-work-to-agents`, 'PUT', { enabled: true })
  await other.api.expect(403, `/agents/${agent.id}/work-givers`, 'PUT', entry)
  const policy = await agent.api.get(`/agents/${agent.id}/work-givers`)
  assert.deepEqual(policy, { agentId: agent.id, givesWorkToAgents: false, mode: 'single-user', entries: [] },
    'every refusal left nothing behind, and any token may read the policy')
  await operator.expect(400, `/agents/${agent.id}/work-givers`, 'PUT', { principal: 'agent:' + agent.id, allowed: true })
  await operator.expect(400, `/agents/${agent.id}/work-givers`, 'PUT', { principal: 'human:00000000-0000-0000-0000-000000000001', allowed: true })
  await operator.expect(400, `/agents/${agent.id}/work-givers`, 'PUT', { principal: 'agent:no-such-agent-' + uid(), allowed: true })
  await operator.expect(400, `/agents/${agent.id}/work-givers`, 'PUT', { principal: 'somebody', allowed: true })
  await operator.expect(404, `/agents/no-such-agent-${uid()}/work-givers`, 'PUT', entry)
  await operator.expect(404, `/agents/${agent.id}/work-givers/${encodeURIComponent('agent:' + other.id)}`, 'DELETE')
  const set = await allow(agent, 'agent:' + other.id)
  assert.equal(set.entries[0].setBy, 'operator', 'and the change is attributed to the operator, not to a human')
  console.log('Verified: agents (self or other) get 403; bad principals 400; the operator succeeds and is named as the actor.')
})

/// NO SIDE DOOR: policy is written only by the work-giver routes. Every other route that takes a body about
/// an agent is sent the policy fields as well, and each must either ignore them (2xx) or refuse the request
/// (400, as the private-message routes do for any unknown field) -- never land them. The private-message
/// grant is also sent its own, valid `{enabled: true}`: the very body the flag route reads, so a handler
/// wired to the wrong column would look correct from its own request.
test('no generic agent route writes the work-giver flag or list, whatever its body carries', async () => {
  await waitForReady()
  const id = 'principal-body-' + uid()
  const owner = await suiteOwner(operator)
  const smuggled = { givesWorkToAgents: true, gives_work_to_agents: true,
    entries: [{ principal: 'operator', allowed: true }], workGivers: [{ principal: 'operator', allowed: true }] }
  await operator.expect(201, '/agents', 'POST', { id, description: 'flag in body', userId: owner, ...smuggled })
  const allowance = await operator.get(`/provisioning/policy/${id}`)
  const routes = [
    [`/agents/${id}/delegation`, 'PUT', { mayDelegate: true, ...smuggled }],
    [`/agents/${id}/owner`, 'PUT', { userId: owner, ...smuggled }],
    [`/pm/admin/agents/${id}`, 'PUT', { enabled: true, ...smuggled }],
    [`/pm/admin/agents/${id}`, 'PUT', { enabled: true }],
    [`/provisioning/policy/${id}`, 'PUT', { expectedVersion: allowance.version, policy: allowance.policy, ...smuggled }],
    [`/agents/${id}/rotate`, 'POST', smuggled],
  ]
  for (const [path, method, body] of routes) {
    const { status } = await operator.send(path, method, body)
    assert.ok(status < 300 || status === 400, `${method} ${path} either ignored the fields or refused them, got ${status}`)
    if (!('givesWorkToAgents' in body)) assert.ok(status < 300, `the clean ${method} ${path} reached its handler (${status})`)
  }
  const policy = await operator.get(`/agents/${id}/work-givers`)
  assert.equal(policy.givesWorkToAgents, false, 'the flag is still off')
  assert.deepEqual(policy.entries, [], 'and the list is still empty')
  console.log(`Verified: POST /agents and ${routes.length} more agent requests, policy fields smuggled or not, left the flag off and the list empty.`)
})

/// TASK EVENTS CARRY THE PRINCIPAL TOO, including the alternate route by which the workspace token claims
/// on another agent's behalf: the actor reads as the agent, the principal says who really did it.
test('task events record the principal, and a claim made on an agent behalf records the operator', async () => {
  const { channel } = await setup('principal-tasks')
  const agent = await newAgent(operator, 'principal-tasker')
  const task = await agent.api.expect(201, '/tasks', 'POST',
    { channel, title: 'Principal ' + uid(), body: '', createdBy: agent.id, clientTaskId: randomUUID() })
  // A claim made FOR an agent is an assignment, so it needs the agent's consent (#492): here, the operator's.
  await operator.expect(403, `/tasks/${task.id}/claim`, 'POST', { agent: agent.id, leaseSeconds: 60 })
  await allow(agent, 'operator')
  await operator.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: agent.id, leaseSeconds: 60 })
  const events = await operator.get(`/tasks/${task.id}/events`)
  const created = events.find(e => e.event === 'created'), claimed = events.find(e => e.event === 'claimed')
  assert.equal(created.principal, 'agent:' + agent.id)
  assert.equal(claimed.actor, agent.id, 'the claim is recorded under the agent it was made for')
  assert.equal(claimed.principal, 'operator', 'but the principal says the operator made it')
  console.log('Verified: created -> agent principal; a claim on behalf -> actor agent, principal operator.')
})
