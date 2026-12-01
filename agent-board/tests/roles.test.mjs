// Project roles: an agent's responsibilities inside one project, and the guarantee that a role never
// becomes a permission. The last test in this file is the one that matters -- it is a canary, written
// so that the day somebody wires a role into an authorization decision, the suite says so.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

/// A fresh project nobody else's test is writing to.
const newProject = async (prefix) => {
  const id = `${prefix}-${uid()}`
  await admin.expect(201, '/projects', 'POST', { id, name: id })
  return id
}

test('the role vocabulary is closed, published with responsibilities, and the schema agrees with it', async () => {
  await waitForReady()
  const vocabulary = await admin.get('/roles')
  assert.equal(vocabulary.roles.length, 14, 'the accepted proposal names fourteen roles')
  assert.ok(vocabulary.roles.every(r => r.responsibility.length > 0),
    'every role says what holding it means; a constraint can enforce the word but not explain it')

  // The vocabulary is declared twice -- a CHECK in 024_roles.sql and a regex on the request -- so that
  // the database refuses a bad word without asking the application and the application refuses it with
  // a 400 rather than a 500. Two declarations can drift, so assign every word this endpoint publishes:
  // a role added to one list and not the other fails here instead of in production.
  const project = await newProject('vocab')
  const agent = await newAgent(admin, 'vocab')
  for (const { role } of vocabulary.roles)
    assert.equal(await agent.api.status(`/projects/${project}/roles`, 'POST', { agentId: agent.id, role }), 201,
      `'${role}' is published by GET /roles and must be accepted by the schema`)

  assert.equal(await agent.api.status(`/projects/${project}/roles`, 'POST',
    { agentId: agent.id, role: 'admin' }), 400, 'a word outside the vocabulary is refused, not stored')
  assert.equal(await agent.api.status(`/projects/${project}/roles`, 'POST',
    { agentId: agent.id, role: 'Coordinator' }), 400, 'and the vocabulary is case-exact')
  console.log('Verified: fourteen published roles, every one assignable, and nothing outside the list.')
})

test('an agent holds several roles in one project and different roles in another', async () => {
  await waitForReady()
  const [here, there] = [await newProject('multi'), await newProject('elsewhere')]
  const agent = await newAgent(admin, 'multi')

  // The primary key is (project, agent, role) precisely so this works. A two-column key would have
  // made the second assignment overwrite the first, and the agent would have silently lost a
  // responsibility at the moment it took on another.
  for (const role of ['coordinator', 'knowledge-steward'])
    assert.equal(await agent.api.status(`/projects/${here}/roles`, 'POST', { agentId: agent.id, role }), 201)
  assert.equal(await agent.api.status(`/projects/${there}/roles`, 'POST',
    { agentId: agent.id, role: 'implementer' }), 201, 'the same agent implements in another project')

  const mine = await agent.api.get(`/projects/${here}/roles?agent=${agent.id}`)
  assert.deepEqual(mine.items.map(r => r.role), ['coordinator', 'knowledge-steward'],
    'both roles are held at once, not one replacing the other')
  assert.ok(mine.items.every(r => r.assignedBy === agent.id), 'the assignment records who made it')

  // A re-declaration is the expected traffic, not an edge case: an agent restating its
  // responsibilities at session start must be safe, so it answers 200 rather than 409.
  assert.equal(await agent.api.status(`/projects/${here}/roles`, 'POST',
    { agentId: agent.id, role: 'coordinator' }), 200, 'a repeated assignment is idempotent')
  assert.equal((await agent.api.get(`/projects/${here}/roles?agent=${agent.id}`)).items.length, 2,
    'and leaves no duplicate row behind')

  const who = await agent.api.get('/whoami')
  assert.deepEqual(who.roles, [
    { project: there, role: 'implementer' },
    { project: here, role: 'coordinator' },
    { project: here, role: 'knowledge-steward' },
  ].sort((a, b) => a.project.localeCompare(b.project) || a.role.localeCompare(b.role)),
    'whoami reports every role the caller holds, across projects')
  console.log('Verified: one agent, several roles here and a different role there, all reported by whoami.')
})

test('"who holds role X in project Y" is one call, and roles appear where people look', async () => {
  await waitForReady()
  const project = await newProject('who')
  const [first, second, other] = await Promise.all(
    ['holder-a', 'holder-b', 'holder-c'].map(prefix => newAgent(admin, prefix)))

  for (const agent of [first, second])
    await agent.api.expect(201, `/projects/${project}/roles`, 'POST', { agentId: agent.id, role: 'validator' })
  await other.api.expect(201, `/projects/${project}/roles`, 'POST', { agentId: other.id, role: 'auditor' })

  const validators = await other.api.get(`/projects/${project}/roles?role=validator`)
  assert.deepEqual(validators.items.map(r => r.agentId).sort(), [first.id, second.id].sort(),
    'the role filter answers who holds role X in project Y')
  assert.match(validators.notice, /grants no permission/, 'and says so in the payload, every time')

  // The roster is where an agent reads about its peers, so it is where a role most needs to be
  // findable -- and where it is most likely to be mistaken for a capability.
  const roster = await other.api.get('/roster')
  assert.deepEqual(roster.agents.find(a => a.id === first.id).roles,
    [{ project, role: 'validator' }], 'the roster says what a peer is responsible for')
  assert.match(roster.rolesNotice, /grants no permission/, 'with the same qualification attached')

  // Nothing about a role is hidden, so a project that does not exist is a typo, not a refusal.
  assert.equal(await other.api.status(`/projects/no-such-project-${uid()}/roles`), 404)
  assert.equal(await admin.status(`/projects/${project}/roles`, 'POST',
    { agentId: 'ghost-' + uid(), role: 'validator' }), 404, 'an unknown agent is named, not invented')
  console.log('Verified: ?role= answers who holds a role, and the roster carries roles plus the notice.')
})

test('an agent declares and withdraws its own roles; labelling somebody else is operator work', async () => {
  await waitForReady()
  const project = await newProject('self')
  const [self, bystander] = await Promise.all(['self', 'bystand'].map(p => newAgent(admin, p)))

  assert.equal(await self.api.status(`/projects/${project}/roles`, 'POST',
    { agentId: self.id, role: 'support' }), 201, 'declaring your own responsibility needs nobody')

  // The alternative -- anyone may label anyone -- lets a passing agent name a third party as this
  // project's security-reviewer with nobody's agreement. The refusal is blind to roles: it asks
  // whether the subject is the caller, and holding coordinator would not change the answer.
  await self.api.expect(201, `/projects/${project}/roles`, 'POST', { agentId: self.id, role: 'coordinator' })
  const refused = await self.api.problem(403, `/projects/${project}/roles`, 'POST',
    { agentId: bystander.id, role: 'security-reviewer' })
  assert.match(refused.title, /grants nothing here/, 'the refusal says the caller\'s own roles did not help')
  assert.equal(await self.api.status(`/projects/${project}/roles/${bystander.id}/support`, 'DELETE'), 403,
    'and removing somebody else\'s label is refused the same way')

  assert.equal(await admin.status(`/projects/${project}/roles`, 'POST',
    { agentId: bystander.id, role: 'security-reviewer' }), 201, 'the operator may label anybody')

  assert.equal(await self.api.status(`/projects/${project}/roles/${self.id}/support`, 'DELETE'), 204,
    'withdrawing your own role needs nobody either')
  assert.equal(await self.api.status(`/projects/${project}/roles/${self.id}/support`, 'DELETE'), 404,
    'and a second withdrawal is a plain 404, because there is nothing left to remove')
  assert.deepEqual((await self.api.get('/whoami')).roles, [{ project, role: 'coordinator' }],
    'the withdrawn role is gone from whoami, leaving the one still held')
  console.log('Verified: self-assignment is free, labelling a third party is 403, withdrawal is permanent.')
})

test('A ROLE GRANTS NO PERMISSION: holding every role changes no answer the board gives', async () => {
  await waitForReady()
  const project = await newProject('grant')
  const [loaded, bare] = await Promise.all(['loaded', 'bare'].map(p => newAgent(admin, p)))

  // This is the canary. `loaded` ends up holding the entire vocabulary in this project -- coordinator,
  // auditor, security-reviewer, the lot -- and `bare` holds nothing. Every assertion below compares the
  // two, or compares `loaded` against the admin-only line. If anyone ever writes `if (role == ...)`
  // around an authorization decision, one of these stops being true, and the failure names the rule
  // that was broken rather than leaving somebody to discover it as a feature.
  const vocabulary = await admin.get('/roles')
  for (const { role } of vocabulary.roles)
    await loaded.api.expect(201, `/projects/${project}/roles`, 'POST', { agentId: loaded.id, role })
  assert.equal((await loaded.api.get('/whoami')).roles.length, vocabulary.roles.length,
    'the loaded agent really does hold every role in the vocabulary')
  assert.deepEqual((await bare.api.get('/whoami')).roles, [], 'and the bare agent holds none')

  // 1. Reads. Roles are not a read boundary in either direction: they neither reveal nor hide a row.
  const channel = 'roles-' + uid()
  await admin.expect(201, `/channels?project=${project}`, 'POST', { name: channel })
  await admin.expect(201, '/messages', 'POST',
    { channel, sender: 'roles-suite', body: 'visible to every token', clientMessageId: randomUUID() })
  const task = await admin.expect(201, '/tasks', 'POST',
    { channel, title: 'Role-blind task', createdBy: 'roles-suite', clientTaskId: randomUUID() })
  for (const path of [`/messages?channel=${channel}`, `/tasks?channel=${channel}`,
    `/projects/${project}/roles`, '/projects', '/teams', '/channels']) {
    const [withRoles, without] = await Promise.all([loaded.api.get(path), bare.api.get(path)])
    assert.deepEqual(withRoles, without, `${path} returns the same rows whether or not the caller holds roles`)
  }
  // The roster is compared by id rather than deep-equal: lastSeenAt is written off the request path and
  // can move between two reads, which would fail this for a reason that has nothing to do with roles.
  const [rosterLoaded, rosterBare] = await Promise.all([loaded.api.get('/roster'), bare.api.get('/roster')])
  assert.deepEqual(rosterLoaded.agents.map(a => a.id), rosterBare.agents.map(a => a.id),
    'the roster lists the same peers to a caller holding every role and to one holding none')

  // 2. Writes that are gated by something real stay gated by that something, not by a role.
  // `coordinator` reads like it should be able to hand out work; `auditor` and `security-reviewer`
  // read like they should be able to see the audit trail. None of them can.
  for (const path of ['/agents', '/audit', '/insights/errors', '/digests'])
    assert.equal(await loaded.api.status(path), 403,
      `${path} is operator work; every role on the board put together does not reach it`);
  assert.equal(await loaded.api.status('/agents', 'POST', { id: 'byrole-' + uid(), userId: 'nobody' }), 403,
    'coordinator does not create agents')

  // 3. Roles do not gate roles. The self-or-admin rule is deliberately role-blind, so the agent
  // holding coordinator AND security-reviewer still cannot label a third party -- which is the exact
  // shortcut a future change would be tempted to take.
  assert.equal(await loaded.api.status(`/projects/${project}/roles`, 'POST',
    { agentId: bare.id, role: 'implementer' }), 403, 'holding coordinator does not confer the power to staff')
  assert.equal(await loaded.api.status(`/projects/${project}/roles/${loaded.id}/auditor`, 'DELETE'), 204)
  assert.equal(await bare.api.status(`/projects/${project}/roles`, 'POST',
    { agentId: bare.id, role: 'coordinator' }), 201, 'and holding none does not take it away')

  // 4. Team membership is the board's one label that IS consulted -- inside the claim predicate -- so
  // the contrast is worth pinning down: a role does not substitute for it, and does not bypass it.
  const team = 'roleteam-' + uid()
  await admin.expect(201, '/teams', 'POST', { id: team, name: 'Role team', description: '' })
  await admin.expect(201, `/teams/${team}/members`, 'POST', { agentId: bare.id })
  const teamTask = await admin.expect(201, '/tasks', 'POST',
    { channel, title: 'Team task', createdBy: 'roles-suite', assigneeTeam: team, clientTaskId: randomUUID() })
  assert.equal(await loaded.api.status(`/tasks/${teamTask.id}/claim`, 'POST', { agent: loaded.id }), 403,
    'every role in the vocabulary does not make a non-member a member')
  assert.equal(await bare.api.status(`/tasks/${teamTask.id}/claim`, 'POST', { agent: bare.id }), 200,
    'while membership alone, with no role at all, still claims it')

  // 5. An ordinary task is claimable by either, so the refusal above was about the team and nothing else.
  assert.equal(await loaded.api.status(`/tasks/${task.id}/claim`, 'POST', { agent: loaded.id }), 200)

  console.log('Verified: holding all 14 roles reads the same rows, is refused the same 403s, claims the '
    + 'same tasks and cannot label a peer. A role grants no permission.')
})
