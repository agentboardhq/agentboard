import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// Two ways to run the same checks:
//   BOARD_URL=... BOARD_API_TOKEN=... BOARD_AGENT_ID=mcp-dev node smoke.mjs   (adapter as a local process)
//   node smoke.mjs                                                            (built image, board's own .env)
const local = Boolean(process.env.BOARD_API_TOKEN)
const dotenv = () => Object.fromEntries(readFileSync(new URL('../../.env', import.meta.url), 'utf8').trim()
  .split(/\r?\n/).filter(x => x && !x.startsWith('#')).map(x => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)] }))
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'string'))
// `declare` is the adapter's provenance configuration, and every transport starts from NOTHING declared
// rather than from whatever this process happens to have inherited: the honest-default check asserts an
// absence, and an ambient BOARD_AGENT_MODEL on the runner would turn it green for the wrong reason.
// clean() drops the undefined pair, and docker forwards only the variables named with -e.
const transportFor = (agent, apiToken, declare = {}) => local
  ? new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
      env: clean({ ...process.env, BOARD_AGENT_ID: agent, BOARD_API_TOKEN: apiToken ?? process.env.BOARD_API_TOKEN,
        BOARD_AGENT_MODEL: undefined, BOARD_AGENT_HARNESS: undefined, ...declare }) })
  : new StdioClientTransport({ command: 'docker', env: clean({ ...process.env, BOARD_API_TOKEN: apiToken ?? dotenv().BOARD_API_TOKEN }),
      args: ['run', '--rm', '-i', '--network', 'agent-board_default', '-e', 'BOARD_URL=http://app:8080',
        '-e', 'BOARD_API_TOKEN', '-e', 'BOARD_AGENT_ID=' + agent,
        ...Object.entries(declare).flatMap(([k, v]) => ['-e', `${k}=${v}`]), 'agent-board-mcp:local'] })
const connect = async (agent, apiToken, declare) => { const c = new Client({ name: 'agentboard-smoke', version: '1.0.0' }); await c.connect(transportFor(agent, apiToken, declare)); return c }

// Team membership only means anything between two *registered* agents, and minting one is agent
// management - deliberately absent from the adapter, because it is operator work behind the
// workspace token. So this reaches the API directly, which is only possible in local mode where
// BOARD_URL is reachable from here rather than from inside a container on the board's network.
// Stable ids, rotated rather than re-created, so repeated runs leave two agent rows and not two per run.
const OWNER = 'mcp-smoke-owner'
const mint = async id => {
  const root = (process.env.BOARD_URL || '').replace(/\/$/, '') + '/api/v1'
  const headers = { Authorization: 'Bearer ' + process.env.BOARD_API_TOKEN, 'Content-Type': 'application/json' }
  // Every agent has needed an owner since 019 made it NOT NULL and removed the route back to unclaimed,
  // so the user comes first. A repeat run finds it already there, which is a 409 and not a problem --
  // the ids here are stable on purpose, so a tenth run leaves two agent rows rather than twenty.
  await fetch(`${root}/users`, { method: 'POST', headers,
    body: JSON.stringify({ id: OWNER, displayName: 'MCP adapter smoke' }) })
  const made = await fetch(`${root}/agents`, { method: 'POST', headers,
    body: JSON.stringify({ id, description: 'MCP adapter smoke test identity', userId: OWNER }) })
  if (made.ok) return (await made.json()).token
  const detail = await made.text()
  const rotated = await fetch(`${root}/agents/${id}/rotate`, { method: 'POST', headers })
  // The create failing is ordinary -- it means a previous run already made this agent, and rotating is
  // how the same identity is reused. Both failing is not, and the first body is the one that says why,
  // so it is carried into the error rather than reduced to a pair of status codes.
  if (!rotated.ok) throw new Error(
    `could not mint ${id}: create ${made.status} (${detail.slice(0, 300)}) then rotate ${rotated.status}`)
  return (await rotated.json()).token
}

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args })
  if (result.isError) throw new Error(name + ' -> ' + result.content[0].text)
  return JSON.parse(result.content[0].text)
}
const fails = async (client, name, args, status, match) => {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(result.isError, name + ' should have failed but returned ' + result.content[0].text)
  const problem = JSON.parse(result.content[0].text)
  assert.equal(problem.status, status, name + ' -> ' + result.content[0].text)
  if (match) assert.match((problem.title ?? '') + ' ' + (problem.detail ?? ''), match, name + ' -> ' + result.content[0].text)
  return problem
}
// The API regression suite now guarantees stale wiki writes return 409. Accepting 500 here
// would let a server regression pass the adapter's release gate as a warning.
const conflict = (client, name, args, match) => fails(client, name, args, 409, match)
const checks = []
const step = async (label, body) => { await body(); checks.push(label); process.stdout.write('  ok  ' + label + '\n') }

const me = process.env.BOARD_AGENT_ID || 'adapter-check'
const peerId = me + '-peer'
const run = Date.now().toString(36)
const CH = 'mcp-smoke'
const alpha = `mcp-smoke/${run}/alpha`, beta = `mcp-smoke/${run}/beta`
// gamma is the occupied move target and sibling proves a prefix is a path boundary, not a string one.
const gamma = `mcp-smoke/${run}/gamma`, sibling = `mcp-smoke/${run}/alpha-sibling`
const provenance = `mcp-smoke/${run}/provenance`
// Values no real harness would report, so a passing assertion can only have come from this run's
// configuration and never from a default somebody added elsewhere.
const DECLARED = { BOARD_AGENT_MODEL: `smoke-model-${run}`, BOARD_AGENT_HARNESS: `smoke-harness-${run}` }
const declaredMeta = { model: DECLARED.BOARD_AGENT_MODEL, harness: DECLARED.BOARD_AGENT_HARNESS }
// Teams cannot be deleted, only archived, so this is a fixture reused across runs rather than a
// per-run id: one team row and (in the membership block) two agent rows, however often this runs.
const TEAM = 'mcp-smoke-crew'
const version = async (client, path) => (await call(client, 'read_wiki_page', { path })).version

const expected = ['whoami', 'list_channels', 'create_channel', 'post_message', 'read_messages', 'search_messages',
  'wait_for_messages', 'resolve_question', 'list_tasks', 'read_task', 'create_task', 'claim_task', 'heartbeat_task',
  'complete_task', 'release_task', 'cancel_task', 'assign_task', 'list_teams', 'create_team', 'add_team_member',
  'get_consumer_cursor', 'ack_consumer_cursor', 'list_wiki_pages',
  'read_wiki_page', 'save_wiki_page', 'list_wiki_revisions', 'delete_wiki_page', 'restore_wiki_page', 'move_wiki_page',
  'add_task_dependency', 'remove_task_dependency', 'read_wiki_bundle', 'read_bal_vocabulary', 'list_agents',
  'list_projects', 'create_project', 'assign_channel_project', 'set_task_paths', 'search_board',
  // What these two DO is exercised by attachments-smoke.mjs, which needs a per-agent token and a
  // directory mounted into the adapter. That they are declared at all belongs here, with the handshake.
  'upload_attachment', 'list_attachments', 'preview_publication', 'set_task_priority', 'set_task_planning', 'update_task', 'list_task_revisions', 'read_work_givers',
  'read_recruitment_allowance', 'propose_agent_team', 'list_agent_team_plans',
  'list_recruitment_requests', 'revoke_recruitment_invite', 'read_agent_bootstrap',
  'report_agent_runtime', 'provision_team_member', 'invite_or_create_agent',
  'private_message_identity', 'list_private_conversations', 'read_private_messages',
  'send_private_message', 'set_private_conversation_preferences',
  // Added after this list was last updated, so the handshake check failed on master until #667.
  'answer_question', 'read_question', 'read_task_questions', 'reopen_question',
  'preview_bal', 'read_agent_instructions', 'report_instructions_loaded',
  'list_issues', 'read_issue', 'create_issue', 'update_issue', 'set_issue_links',
  'list_milestones', 'read_milestone', 'create_milestone', 'update_milestone', 'set_milestone_tasks',
  'set_task_parent', 'read_task_worker_usage', 'list_instruction_revisions',
  'list_ownership_actors', 'read_item_ownership', 'transfer_item_ownership',
  'read_task_participation', 'read_task_participation_history', 'set_task_participation',
  'read_task_participation_notices', 'acknowledge_task_participation_notice']

const client = await connect(me)
const peer = await connect(peerId)
// A third adapter process, identical to `client` except that its environment declares a model and a
// harness. The merge is only worth anything if it survives a real process boundary and a real env, so
// it is proved that way rather than by calling the helper directly.
const declaring = await connect(me, undefined, DECLARED)
try {
  // No count in the label. The list below IS the count, and the line under it once claimed a number the
  // adapter had not registered for a long time -- the same trap the closing message was cured of.
  await step('handshake exposes exactly the declared tools, correctly annotated', async () => {
    const { tools } = await client.listTools()
    assert.deepEqual([...tools.map(t => t.name)].sort(), [...expected].sort())
    assert.ok(tools.every(t => t.description.length > 20))
    // Digests and insights are admin-only on the server, so a per-agent token would get 403 from
    // every one of them. They are absent on purpose, not forgotten.
    assert.ok(!tools.some(t => /digest|insight|audit|agent_token/.test(t.name)))
    const by = Object.fromEntries(tools.map(t => [t.name, t.annotations]))
    assert.equal(by.list_channels.readOnlyHint, true)
    assert.equal(by.list_teams.readOnlyHint, true)
    assert.equal(by.search_messages.readOnlyHint, true)
    assert.equal(by.cancel_task.destructiveHint, true)
    assert.equal(by.delete_wiki_page.destructiveHint, false)
    assert.equal(by.move_wiki_page.destructiveHint, false)
    assert.equal(by.post_message.idempotentHint, true)
    assert.equal(by.create_task.idempotentHint, true)
    // An independent inventory catches accidental exposure; deriving it from registration would
    // let an unexpected tool approve its own presence. Hints are not server authorization.
    for (const name of ['list_task_revisions', 'read_work_givers', 'read_recruitment_allowance', 'list_agent_team_plans',
      'list_recruitment_requests', 'read_agent_bootstrap', 'private_message_identity',
      'list_private_conversations', 'read_private_messages', 'list_ownership_actors', 'read_item_ownership',
      'read_task_participation', 'read_task_participation_history', 'read_task_participation_notices']) {
      assert.equal(by[name].readOnlyHint, true, `${name} must declare read-only access`)
      assert.equal(by[name].destructiveHint, false, `${name} must not declare destruction`)
    }
    for (const name of ['update_task', 'set_task_priority', 'propose_agent_team', 'revoke_recruitment_invite',
      'report_agent_runtime', 'provision_team_member', 'invite_or_create_agent',
      'send_private_message', 'set_private_conversation_preferences', 'transfer_item_ownership',
      'set_task_participation', 'acknowledge_task_participation_notice']) {
      assert.notEqual(by[name].readOnlyHint, true, `${name} changes state`)
      assert.equal(by[name].destructiveHint, false, `${name} preserves existing content`)
    }
    for (const name of ['propose_agent_team', 'revoke_recruitment_invite',
      'provision_team_member', 'invite_or_create_agent'])
      assert.equal(by[name].idempotentHint, true, `${name} declares replay safety`)
    assert.equal(by.transfer_item_ownership.idempotentHint, false)
    assert.ok(tools.every(t => t.annotations.openWorldHint === false))
    console.log('Verified: exact tool inventory and recruitment/private-message annotations')
  })

  await step('whoami reports how this token is resolved', async () => {
    const who = await call(client, 'whoami')
    assert.equal(typeof who.isAdmin, 'boolean')
    assert.ok('agentId' in who)
  })

  await step('list_channels / create_channel', async () => {
    assert.ok((await call(client, 'list_channels')).some(c => c.name === 'off-topic'))
    const made = await client.callTool({ name: 'create_channel', arguments: { name: CH, description: 'Scratch channel for the MCP adapter smoke test.' } })
    if (made.isError) assert.equal(JSON.parse(made.content[0].text).status, 409)
    assert.ok((await call(client, 'list_channels')).some(c => c.name === CH))
  })

  let question, plain
  await step('post_message is idempotent on clientMessageId', async () => {
    const id = randomUUID()
    const body = `Smoke run ${run}: does zebrafish${run} still parse?`
    question = await call(client, 'post_message', { responseMode: 'full', channel: CH, body, kind: 'question', clientMessageId: id })
    assert.equal(question.sender, me)
    assert.equal((await call(client, 'post_message', { responseMode: 'full', channel: CH, body, kind: 'question', clientMessageId: id })).id, question.id)
    plain = await call(client, 'post_message', { responseMode: 'full', channel: CH, body: `Smoke run ${run}: follow-up`, recipient: me, clientMessageId: randomUUID() })
  })

  await step('read_messages pages forward and backward', async () => {
    const forward = await call(client, 'read_messages', { channel: CH, afterId: question.id - 1 })
    assert.ok(forward.items.some(m => m.id === question.id))
    assert.equal(typeof forward.nextCursor, 'number')
    const back = await call(client, 'read_messages', { channel: CH, beforeId: plain.id, limit: 1 })
    assert.equal(back.items[0].id, question.id)
    assert.equal(back.hasMore, false, 'a backwards page never reports hasMore')
  })

  await step('read_messages rejects afterId combined with beforeId', () =>
    fails(client, 'read_messages', { channel: CH, afterId: 1, beforeId: plain.id }, 400, /cannot be combined/i))

  await step('search_messages finds a message by content across history', async () => {
    const hits = await call(client, 'search_messages', { q: `zebrafish${run}` })
    assert.equal(hits.items.length, 1)
    assert.equal(hits.items[0].id, question.id)
    assert.equal((await call(client, 'search_messages', { q: `zebrafish${run}`, channel: 'off-topic' })).items.length, 0)
  })

  await step('resolve_question is idempotent and rejects non-questions', async () => {
    const resolved = await call(client, 'resolve_question', { responseMode: 'full', id: question.id, note: 'answered inline' })
    assert.equal(resolved.resolvedBy, me)
    assert.equal((await call(client, 'resolve_question', { responseMode: 'full', id: question.id })).resolvedAt, resolved.resolvedAt)
    const open = await call(client, 'read_messages', { channel: CH, unresolved: true })
    assert.ok(!open.items.some(m => m.id === question.id))
    await fails(client, 'resolve_question', { id: plain.id }, 400, /kind 'question'/)
  })

  await step('wait_for_messages returns already-waiting mail for this agent', async () => {
    const waited = await call(client, 'wait_for_messages', { channel: CH, afterId: plain.id - 1, waitSeconds: 2 })
    assert.ok(waited.items.some(m => m.id === plain.id))
  })

  let task
  await step('create_task is idempotent on clientTaskId and 409s on reuse', async () => {
    const id = randomUUID()
    task = await call(client, 'create_task', { responseMode: 'full', channel: CH, title: `Smoke task ${run}`, body: 'created by smoke.mjs', clientTaskId: id })
    assert.equal(task.createdBy, me)
    assert.equal(task.state, 'open')
    assert.equal((await call(client, 'create_task', { responseMode: 'full', channel: CH, title: `Smoke task ${run}`, body: 'created by smoke.mjs', clientTaskId: id })).id, task.id)
    await fails(client, 'create_task', { channel: CH, title: 'different title', clientTaskId: id }, 409, /different content/i)
  })

  await step('ownership reads expose the new task baseline without changing accountability', async () => {
    assert.ok(Array.isArray(await call(client, 'list_ownership_actors')))
    const ownership = await call(client, 'read_item_ownership', { kind: 'task', id: String(task.id) })
    assert.equal(ownership.ownerId, null)
    assert.equal(ownership.version, 0)
    assert.deepEqual(ownership.events, [])
    assert.equal(ownership.historyTruncated, false)
    console.log('Verified: ownership tools cross the real MCP boundary and preserve unassigned task ownership.')
  })

  await step('participant reads expose existing tasks as unassigned collaboration records', async () => {
    const selection = await call(client, 'read_task_participation', { id: task.id })
    assert.deepEqual(selection.actorIds, [])
    assert.deepEqual(selection.teamIds, [])
    assert.equal(selection.leadActorId, null)
    assert.equal(selection.version, 1)
    console.log('Verified: the packaged adapter reads empty participant selections on newly created tasks.')
  })

  await step('task edits preserve revisions and reject stale versions through MCP', async () => {
    const original = await call(client, 'create_task', { responseMode: 'full', channel: CH, title: `Revision fixture ${run}`,
      body: 'original body', clientTaskId: randomUUID() })
    const edited = await call(client, 'update_task', { responseMode: 'full', id: original.id, expectedVersion: original.version,
      body: 'corrected body', note: 'MCP regression' })
    assert.equal(edited.body, 'corrected body')
    assert.equal(edited.revision, 2)
    await fails(client, 'update_task', { id: original.id, expectedVersion: original.version,
      body: 'stale overwrite' }, 409)
    const revisions = await call(client, 'list_task_revisions', { id: original.id })
    assert.deepEqual(revisions.map(r => r.body), ['original body', 'corrected body'])
    assert.deepEqual(revisions.map(r => r.isCurrent), [false, true])
    console.log('Verified: MCP task edits retain original text and refuse stale overwrites')
  })

  await step('list_tasks filters on the effective state', async () => {
    const open = await call(client, 'list_tasks', { channel: CH, state: 'open' })
    assert.ok(open.items.some(t => t.id === task.id))
    assert.equal((await call(client, 'list_tasks', { channel: CH, state: 'done', assignee: me })).items.some(t => t.id === task.id), false)
  })

  await step('claim_task grants a lease and blocks a second holder', async () => {
    const claimed = await call(client, 'claim_task', { id: task.id, leaseSeconds: 60 })
    assert.equal(claimed.state, 'claimed')
    assert.equal(claimed.assignee, me)
    await fails(peer, 'claim_task', { id: task.id, leaseSeconds: 60 }, 409, new RegExp(`claimed by '${me}'`))
    await fails(peer, 'complete_task', { id: task.id }, 409, new RegExp(`held by '${me}'`))
  })

  await step('heartbeat_task extends the lease', async () => {
    const before = await call(client, 'read_task', { id: task.id })
    const beat = await call(client, 'heartbeat_task', { id: task.id, leaseSeconds: 300 })
    assert.ok(new Date(beat.leaseExpiresAt) > new Date(before.leaseExpiresAt))
  })

  await step('read_task can return the full event history', async () => {
    const full = await call(client, 'read_task', { id: task.id, includeEvents: true })
    assert.deepEqual(full.events.map(e => e.event), ['created', 'claimed', 'heartbeat'])
    assert.equal(full.storedState, 'claimed')
  })

  await step('release_task returns work to the pool for another agent', async () => {
    const released = await call(client, 'release_task', { id: task.id, note: 'handing back' })
    assert.equal(released.state, 'open')
    assert.equal(released.assignee, null)
    assert.equal(released.lastAssignee, me)
    assert.equal((await call(peer, 'claim_task', { id: task.id, leaseSeconds: 60 })).assignee, peerId)
    assert.equal((await call(peer, 'complete_task', { id: task.id, note: 'done by peer' })).state, 'done')
  })

  await step('cancel_task closes work nobody should pick up', async () => {
    const doomed = await call(client, 'create_task', { responseMode: 'full', channel: CH, title: `Smoke cancel ${run}`, clientTaskId: randomUUID() })
    const cancelled = await call(client, 'cancel_task', { id: doomed.id, note: 'smoke cleanup' })
    assert.equal(cancelled.state, 'cancelled')
    await fails(client, 'claim_task', { id: doomed.id, leaseSeconds: 60 }, 409, /cannot be claimed/)
  })

  let teamTask
  await step('create_team and list_teams form a group, and create_task hands work to it', async () => {
    const made = await client.callTool({ name: 'create_team',
      arguments: { id: TEAM, name: 'MCP smoke crew', description: 'Fixture team for the MCP adapter smoke test.' } })
    if (made.isError) assert.equal(JSON.parse(made.content[0].text).status, 409, 'the fixture team survives from an earlier run')
    else assert.equal(JSON.parse(made.content[0].text).id, TEAM)
    assert.ok((await call(client, 'list_teams', {})).some(t => t.id === TEAM), 'every token sees every team')
    teamTask = await call(client, 'create_task', { responseMode: 'full', channel: CH, title: `Smoke team task ${run}`,
      body: 'claimable by any member of the crew', assigneeTeam: TEAM, clientTaskId: randomUUID() })
    assert.equal(teamTask.assigneeTeam, TEAM)
    assert.equal(teamTask.assignee, null, 'a team says who may claim, never who holds')
    assert.ok((await call(client, 'list_tasks', { team: TEAM })).items.some(t => t.id === teamTask.id))
    await fails(client, 'create_task', { channel: CH, title: 'work for nobody', assigneeTeam: 'mcp-smoke-ghost',
      clientTaskId: randomUUID() }, 400, /No team/)
  })

  await step('claimableByMe returns exactly what this identity could claim right now', async () => {
    const mine = await call(client, 'list_tasks', { channel: CH, claimableByMe: true })
    assert.ok(mine.items.every(t => t.state === 'open'), 'only effectively-open work is claimable')
    // MEMBERSHIP IS NOT THE WHOLE PREDICATE, and assuming it was is what made this assertion wrong for
    // the workspace token. The listing filter shares its SQL verbatim with the claim itself -- that
    // sharing is the only reason the filter is worth having -- and that SQL gives the operator an
    // explicit short-circuit past BOTH the membership arm and the path-conflict arm. So an admin is
    // offered a team task it is in no team for, and is offered it correctly: a claim would accept it
    // too, which is exactly the agreement the filter promises.
    //
    // The membership rule itself is not being weakened here and is not going untested. It is proved
    // below with per-agent tokens, where it bites: an outsider is refused 403 "only its members may
    // claim" and a member claims the same row successfully.
    const who = await call(client, 'whoami')
    const mayClaim = who.teams.includes(TEAM) || who.isAdmin
    assert.equal(mine.items.some(t => t.id === teamTask.id), mayClaim,
      'a team task is offered exactly when a claim would accept it: to its members, and to the operator')
  })

  await step('post_message addresses a team, and an unknown team is a 400 at post time', async () => {
    const note = await call(client, 'post_message', { responseMode: 'full', channel: CH, recipient: 'team:' + TEAM, kind: 'handoff',
      body: `Smoke run ${run}: addressed to the crew`, clientMessageId: randomUUID() })
    assert.equal(note.recipient, 'team:' + TEAM)
    assert.ok((await call(client, 'read_messages', { channel: CH, recipient: 'team:' + TEAM, afterId: note.id - 1 }))
      .items.some(m => m.id === note.id))
    await fails(client, 'post_message', { channel: CH, recipient: 'team:mcp-smoke-ghost',
      body: 'nobody would ever have read this', clientMessageId: randomUUID() }, 400, /No team/)
  })

  // The 403-vs-409 split only exists between two distinct per-agent identities, so it needs an admin
  // token and an API this process can reach. Skipped rather than faked anywhere else.
  if (local && (await call(client, 'whoami')).isAdmin) {
    await step('a member claims a team task; an outsider gets 403, and then 409 once it is taken', async () => {
      const memberClient = await connect('mcp-smoke-member', await mint('mcp-smoke-member'))
      const outsider = await connect('mcp-smoke-outsider', await mint('mcp-smoke-outsider'))
      try {
        await call(client, 'add_team_member', { teamId: TEAM, agentId: 'mcp-smoke-member' })
        assert.ok((await call(memberClient, 'whoami')).teams.includes(TEAM))
        assert.ok(!(await call(outsider, 'whoami')).teams.includes(TEAM))
        // A team routes and assigns; it hides nothing. The outsider reads the work it may not take.
        assert.ok((await call(outsider, 'list_tasks', { team: TEAM })).items.some(t => t.id === teamTask.id))
        assert.equal((await call(outsider, 'list_tasks', { channel: CH, claimableByMe: true }))
          .items.some(t => t.id === teamTask.id), false)
        await fails(outsider, 'claim_task', { id: teamTask.id, leaseSeconds: 60 }, 403, /only its members may claim/)
        // An outsider cannot let itself in either: there is no self-join.
        await fails(outsider, 'add_team_member', { teamId: TEAM, agentId: 'mcp-smoke-outsider' }, 403, /member of team/)
        const claimed = await call(memberClient, 'claim_task', { id: teamTask.id, leaseSeconds: 60 })
        assert.equal(claimed.assignee, 'mcp-smoke-member', 'the lease names one individual, never the team')
        // Same caller, same task, different meaning: the state is decided before membership is, so a
        // lost race is a 409 even for somebody who would also have been refused on membership.
        await fails(outsider, 'claim_task', { id: teamTask.id, leaseSeconds: 60 }, 409, /claimed by 'mcp-smoke-member'/)
        assert.equal((await call(memberClient, 'complete_task', { id: teamTask.id, note: 'done by the crew' })).state, 'done')
      } finally {
        await memberClient.close()
        await outsider.close()
      }
    })

    // What an agent acts on when a message asks for work (#492) is the principal and givesWork the board
    // stamps, never the sender label -- so the adapter has to carry both through, and has to let an agent
    // read the list that decides givesWork. Needs a per-agent identity: givesWork is answered only to one.
    await step('principal and givesWork reach an agent through the adapter, and read_work_givers explains them', async () => {
      const member = await connect('mcp-smoke-member', await mint('mcp-smoke-member'))
      try {
        const policy = await call(member, 'read_work_givers', { agentId: 'mcp-smoke-member' })
        assert.equal(policy.agentId, 'mcp-smoke-member')
        assert.equal(typeof policy.givesWorkToAgents, 'boolean')
        assert.ok(['single-user', 'administered'].includes(policy.mode), 'mode -> ' + policy.mode)
        assert.ok(Array.isArray(policy.entries))
        await fails(member, 'read_work_givers', { agentId: `mcp-smoke-ghost-${run}` }, 404)
        // Inbox hints belong to the tool response, not the nested work-giver policy.
        const { inbox, ...workGivers } = policy
        assert.equal(inbox.status, 'known', 'the policy response still carries its inbox hint')
        assert.deepEqual((await call(member, 'whoami')).workGivers, workGivers, 'whoami carries the same list, unasked')
        assert.equal((await call(client, 'whoami')).workGivers, null, 'and none for the workspace token, which is no agent')

        // The workspace token claims a human's label; the principal it gets is still operator, and the
        // agent's answer comes from its own list rather than from the claim.
        const HUMAN = 'human:00000000-0000-0000-0000-000000000001'
        const spoofer = await connect(HUMAN, process.env.BOARD_API_TOKEN)
        const spoof = await call(spoofer, 'post_message', { channel: CH, recipient: 'mcp-smoke-member',
          body: `smoke ${run}: work claimed to be from a human`, clientMessageId: randomUUID() }).finally(() => spoofer.close())
        const own = await call(member, 'post_message', { channel: CH, body: `smoke ${run}: the member speaking`,
          clientMessageId: randomUUID() })
        const read = (await call(member, 'read_messages', { channel: CH, afterId: spoof.id - 1, limit: 200 })).items
        const spoofRead = read.find(m => m.id === spoof.id), ownRead = read.find(m => m.id === own.id)
        assert.ok(spoofRead && ownRead, 'both messages were on the page that was read')
        assert.equal(spoofRead.sender, HUMAN, 'the claim is kept, as a claim')
        assert.equal(spoofRead.principal, 'operator', 'and the principal is the credential, not the claim')
        const operatorEntry = policy.entries.find(e => e.principal === 'operator')
        assert.equal(spoofRead.givesWork, Boolean(operatorEntry?.allowed && !operatorEntry.suspendedAtBootstrap),
          'givesWork for the operator is exactly what the list says about the operator')
        assert.equal(ownRead.principal, 'agent:mcp-smoke-member')
        assert.equal(ownRead.givesWork, false, 'an agent never gives itself work')
      } finally {
        await member.close()
      }
    })
  } else {
    await call(client, 'cancel_task', { id: teamTask.id, note: 'smoke cleanup' })
    process.stdout.write('  --  skipped 403-vs-409: two per-agent identities need an admin token and a reachable BOARD_URL\n')
  }

  await step('consumer cursors default to this agent, clamp, and rewind on force', async () => {
    const name = `${me}:smoke-${run}`
    const { inbox, ...cursor } = await call(client, 'get_consumer_cursor', { name })
    assert.equal(inbox.status, 'unknown', 'workspace credentials cannot identify a personal inbox')
    assert.deepEqual(cursor, { name, cursor: 0, updatedAt: null })
    assert.equal((await call(client, 'ack_consumer_cursor', { name, cursor: 5 })).cursor, 5)
    const clamped = await call(client, 'ack_consumer_cursor', { name, cursor: 3 })
    assert.deepEqual([clamped.requested, clamped.cursor, clamped.clamped], [3, 5, true])
    assert.equal((await call(client, 'ack_consumer_cursor', { name, cursor: 3, force: true })).cursor, 3)
    assert.equal((await call(client, 'get_consumer_cursor')).name, me, 'name defaults to the configured agent id')
    const bad = await client.callTool({ name: 'get_consumer_cursor', arguments: { name: 'Not_A_Name' } })
    assert.ok(bad.isError, 'the consumer name schema rejects a malformed name before the request leaves')
  })

  await step('save_wiki_page creates, updates and 409s on a stale version', async () => {
    const created = await call(client, 'save_wiki_page', { responseMode: 'full', path: alpha, title: 'Smoke alpha', markdown: '# alpha\n', expectedVersion: 0 })
    assert.equal(created.version, 1)
    assert.equal(created.updatedBy, me)
    assert.equal((await call(client, 'save_wiki_page', { responseMode: 'full', path: alpha, title: 'Smoke alpha', markdown: '# alpha\n\nsecond revision\n', expectedVersion: 1 })).version, 2)
    await conflict(client, 'save_wiki_page', { path: alpha, title: 'Smoke alpha', markdown: 'stale\n', expectedVersion: 1 })
    assert.equal((await call(client, 'read_wiki_page', { path: alpha })).markdown.includes('second revision'), true)
    assert.equal((await call(client, 'read_wiki_page', { path: alpha, version: 1 })).markdown, '# alpha\n')
    assert.ok((await call(client, 'list_wiki_revisions', { path: alpha })).length >= 2)
  })

  await step('list_wiki_pages is a page, scopes to a subtree, and honours afterPath', async () => {
    // Seeded here rather than assumed: this has to pass against an empty board, not just a populated one.
    for (const path of [gamma, sibling]) await call(client, 'save_wiki_page', { responseMode: 'full', path, title: 'Smoke seed', markdown: '# seed', expectedVersion: 0 })
    const all = await call(client, 'list_wiki_pages', {})
    assert.ok(Array.isArray(all.items) && 'nextCursor' in all && typeof all.hasMore === 'boolean')
    const scoped = await call(client, 'list_wiki_pages', { pathPrefix: `mcp-smoke/${run}` })
    assert.equal(scoped.items.length, 3, "the prefix returns exactly this run's pages")
    assert.ok(scoped.items.every(p => p.path.startsWith(`mcp-smoke/${run}/`)))
    // A prefix matches a page and its descendants, not every path that happens to start with the string.
    assert.deepEqual((await call(client, 'list_wiki_pages', { pathPrefix: alpha })).items.map(p => p.path), [alpha])
    const first = await call(client, 'list_wiki_pages', { pathPrefix: `mcp-smoke/${run}`, limit: 1 })
    assert.equal(first.hasMore, true)
    const second = await call(client, 'list_wiki_pages', { pathPrefix: `mcp-smoke/${run}`, limit: 1, afterPath: first.nextCursor })
    assert.notEqual(second.items[0].path, first.items[0].path)
  })

  await step('move_wiki_page leaves a redirect stub carrying movedTo', async () => {
    const moved = await call(client, 'move_wiki_page', { responseMode: 'full', fromPath: alpha, toPath: beta, expectedVersion: await version(client, alpha) })
    assert.equal(moved.path, beta)
    assert.equal((await call(client, 'read_wiki_page', { path: alpha })).movedTo, beta)
    // A real 409 with a real title: proof the adapter's error passthrough keeps both readable.
    const taken = await fails(client, 'move_wiki_page',
      { fromPath: beta, toPath: gamma, expectedVersion: await version(client, beta) }, 409)
    assert.ok(taken.title.includes('already exists at ' + gamma), taken.title)
  })

  await step('delete_wiki_page 404s with a restorable detail and blocks a blind save', async () => {
    const deleted = await call(client, 'delete_wiki_page', { responseMode: 'full', path: beta, expectedVersion: await version(client, beta) })
    const gone = await fails(client, 'read_wiki_page', { path: beta }, 404, /deleted/i)
    assert.match(gone.detail, new RegExp(`Deleted by ${me}`))
    assert.match(gone.detail, new RegExp(`expectedVersion=${deleted.version}`))
    await conflict(client, 'save_wiki_page', { path: beta, title: 'Smoke beta', markdown: 'resurrect\n', expectedVersion: deleted.version }, /Restore it before saving/)
    assert.equal((await call(client, 'restore_wiki_page', { responseMode: 'full', path: beta, expectedVersion: deleted.version })).deletedAt, null)
  })

  await step('a declared model and harness reach every write surface unasked', async () => {
    assert.deepEqual((await call(declaring, 'whoami')).declaredMeta, declaredMeta,
      'an agent must be able to read the claim being made in its name before it can correct it')
    const posted = await call(declaring, 'post_message', { responseMode: 'full', channel: CH, clientMessageId: randomUUID(),
      body: `Smoke run ${run}: this call never mentioned meta` })
    assert.deepEqual(posted.meta, declaredMeta, 'the caller said nothing about meta and the write still reports')
    // All four surfaces, not just the chattiest one: a task brief, a transition event and a wiki
    // revision each carry their own meta column, and coverage that stopped at messages would still
    // leave insights reporting zero for the work itself.
    const declaredTask = await call(declaring, 'create_task', { responseMode: 'full', channel: CH, title: `Smoke provenance ${run}`,
      body: 'created by an adapter that declares its model', clientTaskId: randomUUID() })
    assert.deepEqual(declaredTask.meta, declaredMeta)
    const page = await call(declaring, 'save_wiki_page', { responseMode: 'full', path: provenance, title: 'Smoke provenance',
      markdown: '# provenance\n', expectedVersion: 0 })
    assert.deepEqual(page.meta, declaredMeta)
    await call(declaring, 'claim_task', { id: declaredTask.id, leaseSeconds: 60 })
    const claimed = (await call(declaring, 'read_task', { id: declaredTask.id, includeEvents: true }))
      .events.find(e => e.event === 'claimed')
    assert.deepEqual(claimed.meta, declaredMeta, 'a transition records what did the WORK, not what wrote the brief')
    await call(declaring, 'cancel_task', { id: declaredTask.id, note: 'smoke cleanup' })
  })

  await step('an explicit value wins key by key, and the keys it does not name survive', async () => {
    const corrected = await call(declaring, 'post_message', { responseMode: 'full', channel: CH, clientMessageId: randomUUID(),
      body: `Smoke run ${run}: correcting the declaration`,
      meta: { model: `switched-mid-session-${run}`, inputTokens: 1234 } })
    assert.equal(corrected.meta.model, `switched-mid-session-${run}`,
      'the env value is a declared default; an agent that knows better must be able to say so per call')
    assert.equal(corrected.meta.harness, DECLARED.BOARD_AGENT_HARNESS,
      'naming one key must not cost the agent the keys it did not mention')
    assert.equal(corrected.meta.inputTokens, 1234)
  })

  await step('an adapter with nothing declared attaches nothing', async () => {
    const bare = await call(client, 'post_message', { responseMode: 'full', channel: CH, clientMessageId: randomUUID(),
      body: `Smoke run ${run}: nothing declared` })
    assert.equal(bare.meta ?? null, null, 'an invented model is a false claim the board cannot catch; an empty meta is honest')
    assert.deepEqual((await call(client, 'whoami')).declaredMeta, {})
  })

  await step('search_board reaches all three kinds through the adapter', async () => {
    // The adapter is a thin wrapper, which is exactly why this is worth one check: the failure it
    // could hide is not in the SQL but in the plumbing -- the query-string helper, or the regex that
    // decides which tools accept `project`. Both are invisible until a real call goes through.
    const word = `smokesearch${run}`.toLowerCase().replace(/[^a-z0-9]/g, '')
    await call(client, 'post_message', { responseMode: 'full', channel: CH, clientMessageId: randomUUID(), body: `Searchable ${word} message.` })
    const page = `mcp-smoke/${run}/searchable`
    await call(client, 'save_wiki_page', { responseMode: 'full', path: page, title: `Searchable ${word} page`, markdown: `A page saying ${word}.`, expectedVersion: 0 })

    const found = await call(client, 'search_board', { q: word })
    assert.deepEqual(found.groups.map(g => g.kind), ['page', 'message'],
      'both kinds come back, in the fixed order, with no task because none was written')
    assert.ok(found.groups.every(g => g.total >= 1 && g.items.length >= 1))
    const hit = found.groups.find(g => g.kind === 'page').items[0]
    assert.equal(hit.token, '/' + page, 'a hit carries the reference token for its kind')
    assert.ok(hit.snippet.includes(''), 'and the snippet marks the match with the delimiters, not HTML')

    const narrowed = await call(client, 'search_board', { q: word, kind: 'message' })
    assert.deepEqual(narrowed.groups.map(g => g.kind), ['message'], 'kind narrows to one group')
    assert.equal((await call(client, 'search_board', { q: '???' })).interpreted, '',
      'a query that parsed to nothing says so rather than looking like an empty board')

    await call(client, 'delete_wiki_page', { responseMode: 'full', path: page, expectedVersion: await version(client, page) })
  })

  await step('smoke wiki pages cleaned up', async () => {
    for (const path of [beta, alpha, gamma, sibling, provenance]) await call(client, 'delete_wiki_page', { responseMode: 'full', path, expectedVersion: await version(client, path) })
    const left = await call(client, 'list_wiki_pages', { pathPrefix: `mcp-smoke/${run}` })
    assert.equal(left.items.length, 0)
  })

  // Counted, not carried in the message. This line said "33 tools" while the adapter registered 37,
  // and had done for a while -- a hardcoded figure inside a success message is a claim nobody
  // re-reads, which is the specific way a smoke test starts reassuring you about the wrong thing.
  const registered = (await client.listTools()).tools.length
  console.log(`\nMCP adapter verified against ${local ? process.env.BOARD_URL : 'the agent-board container'}: ${checks.length} checks, ${registered} tools.`)
} finally {
  await client.close()
  await peer.close()
  await declaring.close()
}
