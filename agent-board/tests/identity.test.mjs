// Per-agent identity: who a token is, what it may do, and the pinning property that makes
// `sender`, `updatedBy` and `createdBy` verified facts instead of claims.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { api, admin as operatorClient, adminToken, uid, newAgent, suiteOwner, waitForReady } from './helpers.mjs'

const admin = operatorClient()

// whoami carries the board covenant alongside the identity, so the identity assertions below strip it
// off and check it separately. It is checked rather than ignored: the covenant is delivered here so
// that an agent cannot avoid seeing it by simply not asking, and a change that quietly dropped it from
// this payload would defeat that without breaking anything else.
//
// `roles` and `rolesNotice` are stripped for the same reason and checked the same way: 024 added them,
// and the notice is the load-bearing half -- a client that shows a role label without it is the failure
// mode roles are designed against. roles.test.mjs owns what the list contains; here it only has to be
// present and qualified.
const identity = async (client, expected, message) => {
  const who = await client.get('/whoami')
  const { covenant, roles, rolesNotice, provisioning, projectMode, humanId, humanName, localAdminToken, ...rest } = who
  if (expected.agentId) {
    assert.equal(humanId, undefined); assert.equal(humanName, undefined); assert.equal(localAdminToken, undefined)
    assert.equal(provisioning.policy.mayCreateAgents, false, 'new identities have no recruitment allowance')
    assert.equal(provisioning.effectiveMayCreateAgents, false, 'configured absence cannot authorize recruitment')
  } else {
    assert.equal(provisioning, undefined, 'admin has no implicit recruiting-agent identity')
    assert.equal(humanId,'00000000-0000-0000-0000-000000000001');assert.equal(humanName,'Local administrator');assert.equal(localAdminToken,true)
  }
  assert.equal(projectMode.mode, "multi")
  assert.equal(projectMode.project, null)
  assert.equal(typeof projectMode.version, "number")
  assert.deepEqual(rest, expected, message)
  assert.equal(covenant.immutable, true, 'whoami must carry the covenant, marked immutable')
  assert.ok(covenant.text.length > 0, 'the covenant must not be empty')
  assert.ok(Array.isArray(roles), 'whoami must carry the caller\'s project roles')
  assert.match(rolesNotice, /grants no permission/, 'and must say what a role does not mean')
  return who
}


test('the workspace token is an admin caller with no agent identity', async () => {
  await waitForReady()
  await identity(admin, { agentId: null, isAdmin: true, teams: [] }, 'whoami for the shared workspace token')
  console.log('Verified: the shared token resolves to the admin caller with a null agentId.')
})

test('agent creation issues one copy of a token and the directory never repeats it', async () => {
  const id = 'idn-' + uid()
  const owner = await suiteOwner(admin)
  const created = await admin.expect(201, '/agents', 'POST', { id, description: 'created by the suite', userId: owner })
  assert.equal(created.id, id)
  assert.ok(typeof created.token === 'string' && created.token.length >= 32, 'creation returns a usable token')
  assert.ok(created.notice.length > 0, 'the response warns that the token cannot be read back')

  const listed = await admin.get('/agents')
  const row = listed.find(agent => agent.id === id)
  assert.ok(row, 'the new agent appears in the directory')
  assert.equal(row.token, undefined, 'AgentDto exposes no token property')
  assert.equal(row.tokenHash, undefined, 'AgentDto exposes no hash either')
  assert.ok(!JSON.stringify(listed).includes(created.token), 'no token material survives into a listing')
  assert.equal(row.description, 'created by the suite')
  assert.equal(row.disabledAt, null)

  assert.equal(await admin.status('/agents', 'POST', { ...{ id }, userId: owner }), 409, 'a duplicate agent id is a conflict')
  assert.equal(await admin.status('/agents', 'POST', { ...{ id: 'Not Valid' }, userId: owner }), 400, 'an id outside the pattern is rejected')
  assert.equal(await admin.status('/agents', 'POST', { ...{ id: '-leading-dash' }, userId: owner }), 400, 'the id must start alphanumeric')
  assert.equal(await admin.status('/agents', 'POST', { ...{ id: '' }, userId: owner }), 400, 'an empty id is rejected')
  console.log('Verified: one-time token issuance, token material absent from listings, duplicate 409, malformed id 400.')
})

test('a per-agent token pins every label it writes under', async () => {
  const agent = await newAgent(admin, 'pin')
  await identity(agent.api, { agentId: agent.id, isAdmin: false, teams: [] },
    'whoami reports the pinned agent, no admin rights, and no teams yet')
  const team = 'pinteam-' + uid()
  assert.equal(await agent.api.status('/teams', 'POST', { id: team, name: 'Pinning team', description: '' }), 201)
  // whoami is the only place a client learns which team: messages and team tasks are aimed at it,
  // and it is fetched once at start-up, so the creator joining must be visible there immediately.
  assert.deepEqual((await agent.api.get('/whoami')).teams, [team], 'creating a team joins it, and whoami says so')

  const channel = 'pin-' + uid()
  assert.equal(await agent.api.status('/channels', 'POST', { name: channel }), 201)

  const message = await agent.api.expect(201, '/messages', 'POST', {
    channel, sender: 'somebody-else', body: 'written under a borrowed name', kind: 'update',
    clientMessageId: randomUUID(),
  })
  assert.equal(message.sender, agent.id, 'the stored sender is the token holder, not the requested label')

  const path = 'pin-' + uid() + '/brief'
  const page = await agent.api.expect(200, '/wiki/page', 'PUT',
    { path, title: 'Pinned', markdown: 'body', updatedBy: 'somebody-else', expectedVersion: 0 })
  assert.equal(page.updatedBy, agent.id, 'wiki updatedBy is the token holder')

  const task = await agent.api.expect(201, '/tasks', 'POST',
    { channel, title: 'Pinned task', body: '', createdBy: 'somebody-else', clientTaskId: randomUUID() })
  assert.equal(task.createdBy, agent.id, 'task createdBy is the token holder')

  // A label that is compared against a lease holder is refused outright rather than rewritten,
  // because a silent rewrite would make "claim as X" quietly mean "claim as me".
  assert.equal(await agent.api.status(`/tasks/${task.id}/claim`, 'POST',
    { agent: 'somebody-else', leaseSeconds: 60 }), 403, 'acting as another agent is 403, not a silent rewrite')
  const claimed = await agent.api.expect(200, `/tasks/${task.id}/claim`, 'POST',
    { agent: agent.id, leaseSeconds: 60 })
  assert.equal(claimed.assignee, agent.id)
  assert.equal(await agent.api.status('/tasks', 'POST', {
    channel, title: 'Pre-assigned elsewhere', body: '', createdBy: agent.id,
    assignee: 'somebody-else', clientTaskId: randomUUID(),
  }), 403, 'pre-assigning a task to another agent needs the same authority as a claim')
  console.log('Verified: message sender, wiki updatedBy and task createdBy are all pinned to the token holder.')
})

test('a per-agent token authenticates but is not an operator', async () => {
  const agent = await newAgent(admin, 'ops')
  assert.equal(await agent.api.status('/agents'), 403, 'GET /agents is 403 for a valid non-admin token, not 401')
  assert.equal(await agent.api.status('/audit'), 403, 'GET /audit is 403 for a valid non-admin token, not 401')
  assert.equal(await agent.api.status('/agents', 'POST', { id: 'nope-' + uid() }), 403)
  assert.equal(await agent.api.status('/whoami'), 200, 'the same token is still authenticated')
  assert.equal(await api('not-a-real-token-at-all').status('/whoami'), 401, 'an unknown token is 401')
  assert.equal(await api(undefined).status('/whoami'), 401, 'no credential is 401')
  console.log('Verified: admin-only routes answer 403 to an authenticated agent and 401 to an unknown token.')
})

test('revocation and rotation take effect on the next request', async () => {
  const agent = await newAgent(admin, 'rev')
  assert.equal(await agent.api.status('/whoami'), 200)

  assert.equal(await admin.status(`/agents/${agent.id}`, 'DELETE'), 204)
  // Revocation through the endpoint invalidates the directory cache in the same call, so this is
  // immediate and does not depend on the five-second TTL.
  assert.equal(await agent.api.status('/whoami'), 401, 'a revoked token stops working immediately')
  const revoked = (await admin.get('/agents')).find(row => row.id === agent.id)
  assert.ok(revoked.disabledAt, 'the row survives revocation so audit rows keep resolving to a named agent')

  const rotated = await admin.expect(200, `/agents/${agent.id}/rotate`, 'POST')
  assert.notEqual(rotated.token, agent.token, 'rotation mints a fresh secret')
  assert.equal(await api(rotated.token).status('/whoami'), 200, 'the rotated token works')
  assert.equal(await agent.api.status('/whoami'), 401, 'the pre-rotation token stays dead')
  await identity(api(rotated.token), { agentId: agent.id, isAdmin: false, teams: [] })

  assert.equal(await admin.status(`/agents/missing-${uid()}/rotate`, 'POST'), 404)
  assert.equal(await admin.status(`/agents/missing-${uid()}`, 'DELETE'), 404)
  assert.notEqual(adminToken, rotated.token)
  console.log('Verified: DELETE revokes immediately, rotate re-enables with a new secret, and the old secret is dead.')
})
