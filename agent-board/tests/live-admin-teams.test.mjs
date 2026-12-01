// Team management is gated three ways: an administrator may manage any team, a member may manage its own, and
// anyone may adopt a team that has no members at all. Each gate was a separate read made before an autocommitted
// write -- the administrator flag from authentication, a membership lookup, an "is it empty" read -- so the
// answer could change before the write landed (#531, #633). Each test parks the write on the lock it really
// takes, changes the answer meanwhile, and requires the write to be refused: a demoted or logged-out
// administrator, a member removed while its add waited, an agent "adopting" a team that just gained a member.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-teams-test-only-password'

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Team authority fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}
const demote = a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`
const logout = a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`

/// Parks `request` behind `heldSql`, optionally changes something on its own while it waits, releases, returns the status.
async function behind(heldSql, during, request) {
  const held = await heldChange(heldSql)
  let pending
  try {
    pending = request()
    await held.blocking()
    if (during) await sql(during)
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}
const lockTeam = id => `SELECT id FROM teams WHERE id='${id}' FOR UPDATE;`
const members = async id => sql(`SELECT coalesce(string_agg(agent_id, ',' ORDER BY agent_id), '') FROM team_members WHERE team_id='${id}'`)
const archived = async id => sql(`SELECT archived_at IS NOT NULL FROM teams WHERE id='${id}'`)

async function team(owner) {
  const id = 'team-race-' + uid()
  await owner.api.expect(201, '/teams', 'POST', { id, name: id })
  return id
}

test('an administrator demoted or logged out while a team write waits cannot manage a team it is not in', async () => {
  await waitForReady()
  const owner = await newAgent(operator, 'team-owner'), recruit = await newAgent(operator, 'team-recruit'), outcomes = {}
  for (const [how, change] of [['demote', demote], ['logout', logout]]) {
    let a = await signedAdmin(), id = await team(owner), before = await members(id)
    const add = await behind(lockTeam(id), change(a), () => a.api.status(`/teams/${id}/members`, 'POST', { agentId: recruit.id }))
    outcomes[how + ' add'] = [add, (await members(id)) === before]
    a = await signedAdmin(); id = await team(owner)
    const archive = await behind(lockTeam(id), change(a), () => a.api.status(`/teams/${id}/archive`, 'POST'))
    outcomes[how + ' archive'] = [archive, await archived(id)]
  }
  assert.deepEqual(outcomes, { 'demote add': [403, true], 'demote archive': [403, 'f'], 'logout add': [403, true], 'logout archive': [403, 'f'] })
  console.log('Verified: a demoted or logged-out administrator cannot add members to, or archive, a team it is not in.')
})

test('a member removed while its add waited cannot add anyone', async () => {
  const owner = await newAgent(operator, 'team-owner'), member = await newAgent(operator, 'team-member'), recruit = await newAgent(operator, 'team-recruit')
  const id = await team(owner)
  await owner.api.expect(201, `/teams/${id}/members`, 'POST', { agentId: member.id })
  // The held transaction removes the member itself, so the add can only proceed after the removal committed.
  const status = await behind(`DELETE FROM team_members WHERE team_id='${id}' AND agent_id='${member.id}'; ${lockTeam(id)}`, null,
    () => member.api.status(`/teams/${id}/members`, 'POST', { agentId: recruit.id }))
  assert.equal(status, 403)
  assert.equal(await members(id), owner.id, 'only the owner remains; the recruit was not added')
  console.log('Verified: membership is decided when the add commits, not when it was read.')
})

test('an agent cannot adopt a team that gained a member while its adoption waited', async () => {
  const owner = await newAgent(operator, 'team-owner'), late = await newAgent(operator, 'team-late'), adopter = await newAgent(operator, 'team-adopter')
  const id = await team(owner)
  await owner.api.expect(204, `/teams/${id}/members/${owner.id}`, 'DELETE')   // the team is now empty
  const status = await behind(`INSERT INTO team_members(team_id, agent_id, role, added_by) VALUES ('${id}', '${late.id}', 'member', 'test'); ${lockTeam(id)}`, null,
    () => adopter.api.status(`/teams/${id}/members`, 'POST', { agentId: adopter.id }))
  assert.equal(status, 403)
  assert.equal(await members(id), late.id, 'the adopter did not walk into a team that has a member')
  console.log('Verified: an empty team is adopted only if it is still empty when the adoption commits.')
})

// Human accounts have no agent identity and so are never members: a demoted administrator has no member rule to
// fall back on here, which is why the refusals above are 403 for demotion and logout alike.
test('live administrators, members, self-leave and empty adoption keep working', async () => {
  const owner = await newAgent(operator, 'team-owner'), recruit = await newAgent(operator, 'team-recruit'), live = await signedAdmin()
  let id = await team(owner)
  await live.api.expect(201, `/teams/${id}/members`, 'POST', { agentId: recruit.id })
  await owner.api.expect(204, `/teams/${id}/members/${recruit.id}`, 'DELETE')
  await owner.api.expect(201, `/teams/${id}/members`, 'POST', { agentId: recruit.id })
  await recruit.api.expect(204, `/teams/${id}/members/${recruit.id}`, 'DELETE')   // leaving needs no permission
  const outsider = await newAgent(operator, 'team-outsider')
  await outsider.api.expect(403, `/teams/${id}/members`, 'POST', { agentId: outsider.id })
  await live.api.expect(200, `/teams/${id}/archive`, 'POST')
  await operator.expect(200, `/teams/${id}/unarchive`, 'POST')
  id = await team(owner)
  await owner.api.expect(204, `/teams/${id}/members/${owner.id}`, 'DELETE')
  await outsider.api.expect(201, `/teams/${id}/members`, 'POST', { agentId: outsider.id })   // empty-team adoption
  console.log('Verified: live administrator and member management, self-leave, outsider refusal and empty-team adoption are unchanged.')
})

// REVIEW ^1271. Remove-member and unarchive under the same three changes -- demotion, logout and an
// expiry with nothing changing but the clock -- each during the write's own row wait.
const expireDuring = a => async () => {
  await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
  return () => until('the session expired', async () =>
    await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50)
}
/// Like `behind`, but the change may be an async step (an expiry) rather than SQL.
async function behindStep(heldSql, step, request) {
  const held = await heldChange(heldSql)
  let pending
  try {
    pending = request()
    await held.blocking()
    await step()
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

test('remove-member and unarchive by an administrator demoted, logged out or expired while they wait are refused', async () => {
  const owner = await newAgent(operator, 'team-owner'), member = await newAgent(operator, 'team-member'), outcomes = {}
  for (const how of ['demote', 'logout', 'expiry']) {
    const step = async a => how === 'expiry' ? (await expireDuring(a)())() : sql(how === 'demote' ? demote(a) : logout(a))
    let a = await signedAdmin(), id = await team(owner)
    await owner.api.expect(201, `/teams/${id}/members`, 'POST', { agentId: member.id })
    let before = await members(id), wait = how === 'expiry' ? await expireDuring(a)() : null
    const remove = await behindStep(`SELECT agent_id FROM team_members WHERE team_id='${id}' AND agent_id='${member.id}' FOR UPDATE;`,
      () => wait ? wait() : step(a), () => a.api.status(`/teams/${id}/members/${member.id}`, 'DELETE'))
    outcomes[how + ' remove'] = [remove, (await members(id)) === before]
    a = await signedAdmin(); id = await team(owner)
    await owner.api.expect(200, `/teams/${id}/archive`, 'POST')
    wait = how === 'expiry' ? await expireDuring(a)() : null
    const unarchive = await behindStep(lockTeam(id), () => wait ? wait() : step(a), () => a.api.status(`/teams/${id}/unarchive`, 'POST'))
    outcomes[how + ' unarchive'] = [unarchive, await archived(id)]
  }
  assert.deepEqual(outcomes, Object.fromEntries(['demote', 'logout', 'expiry'].flatMap(how =>
    [[how + ' remove', [403, true]], [how + ' unarchive', [403, 't']]])))
  console.log('Verified: remove-member and unarchive by an administrator demoted, logged out or expired during their wait are refused.')
})

// Creating a team needs no administration, but a named human creating one must still hold a live session
// when it commits: "any authenticated caller" is not a caller whose session ended while the create waited.
test('a named human whose session ends while its team create waits does not create the team', async () => {
  const outcomes = {}
  for (const how of ['logout', 'expiry']) {
    const a = await signedAdmin(), id = 'team-create-' + uid()
    const wait = how === 'expiry' ? await expireDuring(a)() : () => sql(logout(a))
    // An uncommitted insert of the same id: the create waits on it, then proceeds once it rolls back.
    const held = await heldChange(`INSERT INTO teams(id, name, description, created_by) VALUES ('${id}', 'held', '', 'operator');`)
    let pending
    try {
      pending = a.api.status('/teams', 'POST', { id, name: id })
      await held.blocking()
      await wait()
    } finally { held.close() }
    try { outcomes[how] = [await pending, await sql(`SELECT count(*) FROM teams WHERE id='${id}'`)] } finally { await pending?.catch(() => {}) }
  }
  assert.deepEqual(outcomes, { logout: [403, '0'], expiry: [403, '0'] })
  console.log("Verified: a named human's team create needs a live session at commit.")
})
