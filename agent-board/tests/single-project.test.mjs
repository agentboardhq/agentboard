import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin, uid, newAgent, waitForReady } from './helpers.mjs'

test('single-project mode requires reviewed operator transition and restores unchanged records on return', async () => {
  await waitForReady()
  const a=admin(), suffix=uid(), project='single-'+suffix, outside='outside-'+suffix
  for(const id of [project,outside]) await a.expect(201,'/projects','POST',{id,name:id})
  for(const id of [project,outside]) await a.expect(201,'/channels?project='+id,'POST',{name:id})
  const agent=await newAgent(a,'mode-reader')
  await agent.api.expect(403,'/project-mode/preview?project='+project)
  await agent.api.expect(403,'/project-mode','PUT',{})
  const team='mode-team-'+suffix
  await agent.api.expect(201,'/teams','POST',{id:team,name:team})
  await a.expect(204,'/provisioning/policy/'+agent.id,'PUT',{expectedVersion:0,policy:{mayCreateAgents:true,projects:[project,outside],teams:[team],roles:['implementer'],modes:['invite'],maxAgents:3,maxInviteMinutes:60}})
  const recruit={requestId:randomUUID(),agentId:'mode-child-'+suffix,purpose:'Fixture',project:outside,team,role:'implementer',mode:'invite',expiresInMinutes:30}
  const oldPlan={id:randomUUID(),title:'Outside plan',objective:'Do not silently retarget',maxTeamTurns:1,members:[{...recruit,runtime:'codex',model:'fixture',host:'fixture',worktree:'/tmp/fixture',maxTurns:1,timeoutSeconds:60,startup:false}]}
  await agent.api.expect(200,'/provisioning/plans','POST',oldPlan)
  await a.expect(200,'/provisioning/plans/'+oldPlan.id+'/decision','POST',{decision:'approve'})
  const prior=await a.get('/project-mode')
  assert.equal(prior.mode,'multi')
  const preview=await a.get('/project-mode/preview?project='+project)
  assert.ok(preview.inventory.some(p=>p.id===outside))
  const setting={project,expectedVersion:preview.current.version,confirmation:preview.confirmation}
  await a.expect(409,'/project-mode','PUT',{...setting,confirmation:'not-reviewed'})
  const foreign=await a.expect(201,'/tasks','POST',{channel:outside,title:'Preserved outside task',createdBy:'operator',clientTaskId:randomUUID()})
  // Preview fingerprints include the inventory: even a newly filed task requires another review.
  await a.expect(409,'/project-mode','PUT',setting)
  const fresh=await a.get('/project-mode/preview?project='+project)
  const changed=await a.expect(200,'/project-mode','PUT',{project,expectedVersion:fresh.current.version,confirmation:fresh.confirmation})
  assert.equal(changed.mode,'single')
  try {
    assert.equal((await agent.api.get('/whoami')).projectMode.project,project)
    assert.equal((await a.get('/projects')).projectMode.project,project)
    assert.deepEqual((await a.get('/channels')).map(c=>c.name),[project])
    await a.expect(409,'/tasks?project='+outside)
    await a.expect(409,'/projects','POST',{id:'forbidden-'+suffix,name:'No silent extra project'})
    await a.expect(409,'/channels/'+project+'/project','PUT',{targetProject:outside,expectedProject:project})
    await a.expect(404,'/tasks/'+foreign.id)
    await a.expect(404,'/tasks','POST',{channel:outside,title:'Wrong project',createdBy:'operator',clientTaskId:randomUUID()})
    const own=await a.expect(201,'/tasks','POST',{channel:project,title:'Dedicated task',createdBy:'operator',clientTaskId:randomUUID()})
    const tasks=await a.get('/tasks?channel='+project)
    assert.equal(tasks.hasMore,false)
    assert.equal(tasks.scope.project,project)
    assert.deepEqual(tasks.items.map(t=>t.id),[own.id])
    await agent.api.expect(409,'/provisioning/requests','POST',recruit)
    await agent.api.expect(409,'/provisioning/plans/'+oldPlan.id+'/members/'+recruit.agentId,'POST')
    await agent.api.expect(409,'/provisioning/plans','POST',{...oldPlan,id:randomUUID()})
    const connection={id:randomUUID(),expectedVersion:0,name:'Dedicated Slack',provider:'slack',tenant:'fixture',bridgeAgent:agent.id,credentialRef:'fixture-slack',resources:['C1'],state:'configured',grants:[]}
    const connected=await a.expect(201,'/connections','POST',connection)
    assert.equal(connected.project,project)
    await a.expect(409,'/connections','POST',{...connection,id:randomUUID(),project:outside})
    const connections=await a.get('/connections')
    assert.equal(connections.hasMore,false)
    assert.deepEqual(connections.items.map(c=>c.id),[connected.id])
    const ch=await a.expect(201,'/channels','POST',{name:'default-'+suffix})
    assert.equal(ch.project,project)
    const path='single/'+suffix
    const page=await a.expect(200,'/wiki/page','PUT',{path,title:'Dedicated page',markdown:'Original',updatedBy:'operator',expectedVersion:0})
    assert.equal(page.project,project)
    await a.expect(409,'/wiki/page','PUT',{path:'wrong/'+suffix,title:'Wrong',markdown:'Wrong',updatedBy:'operator',expectedVersion:0,project:outside})
    const onboarding=await agent.api.get('/wiki/bundle?path=onboarding')
    assert.ok(onboarding.pages>1)
    assert.equal(onboarding.scope.project,'board')
    assert.ok((await a.get('/covenant')).text)
    await a.expect(200,'/pm/me')
    // Existing explicit scope callers and default clients agree on the same page and version.
    assert.equal((await a.get('/wiki/page?path='+path+'&project='+project)).version,page.version)
    const singlePreview=await a.get('/project-mode/preview')
    await a.expect(409,'/project-mode','PUT',{project:null,expectedVersion:prior.version,confirmation:singlePreview.confirmation})
    console.log('Verified: operator preview, source inventory changes, default attribution, conflicting targets and shared onboarding are enforced.')
  } finally {
    const restore=await a.get('/project-mode/preview')
    await a.expect(200,'/project-mode','PUT',{project:null,expectedVersion:restore.current.version,confirmation:restore.confirmation})
  }
  const restored=await a.get('/tasks/'+foreign.id)
  assert.equal(restored.id,foreign.id); assert.equal(restored.version,foreign.version)
  assert.equal((await a.get('/project-mode')).mode,'multi')
  console.log('Verified: multi→single→multi preserves excluded task IDs, revisions and history without moving records.')
})


test('project-mode review includes issue-only and milestone-only projects and refuses stale planning inventories', async () => {
  const a=admin(), suffix=uid(), project='planning-mode-'+suffix, issueProject='issue-only-'+suffix, milestoneProject='milestone-only-'+suffix
  for(const id of [project,issueProject,milestoneProject])await a.expect(201,'/projects','POST',{id,name:id})
  for(const reserved of ['board','unassigned'])await a.expect(400,'/project-mode/preview?project='+reserved)
  const initial=await a.get('/project-mode/preview?project='+project)
  const issue=await a.expect(201,'/issues','POST',{project:issueProject,title:'Untriaged problem',description:'No channels or tasks required',clientIssueId:randomUUID()})
  await a.expect(409,'/project-mode','PUT',{project,expectedVersion:initial.current.version,confirmation:initial.confirmation})
  const afterIssue=await a.get('/project-mode/preview?project='+project)
  const milestone=await a.expect(201,'/milestones','POST',{project:milestoneProject,title:'Unscheduled outcome',acceptanceCriteria:'No channels or tasks required',clientMilestoneId:randomUUID()})
  await a.expect(409,'/project-mode','PUT',{project,expectedVersion:afterIssue.current.version,confirmation:afterIssue.confirmation})
  const reviewed=await a.get('/project-mode/preview?project='+project)
  for(const [id,issues,milestones] of [[issueProject,1,0],[milestoneProject,0,1]]){
    const row=reviewed.inventory.find(p=>p.id===id)
    assert.equal(row.issues,issues);assert.equal(row.milestones,milestones)
    assert.equal(row.channels+row.messages+row.tasks+row.pages+row.connections,0)
  }
  const current=await a.expect(200,'/project-mode','PUT',{project,expectedVersion:reviewed.current.version,confirmation:reviewed.confirmation})
  assert.equal(current.project,project)
  try {
    assert.deepEqual((await a.get('/issues')).items,[])
    assert.deepEqual((await a.get('/milestones')).items,[])
    await a.expect(404,'/issues/'+issue.id)
    await a.expect(404,'/milestones/'+milestone.id)
    await a.expect(409,'/issues?project='+issueProject)
    await a.expect(409,'/milestones?project='+milestoneProject)
    await a.expect(409,'/issues','POST',{project:issueProject,title:'Wrong project',description:'Refused',clientIssueId:randomUUID()})
    await a.expect(409,'/milestones','POST',{project:milestoneProject,title:'Wrong project',acceptanceCriteria:'Refused',clientMilestoneId:randomUUID()})
    assert.equal((await a.get('/wiki/bundle?path=onboarding')).scope.project,'board')
  } finally {
    const restore=await a.get('/project-mode/preview')
    await a.expect(200,'/project-mode','PUT',{project:null,expectedVersion:restore.current.version,confirmation:restore.confirmation})
  }
  assert.equal((await a.get('/issues/'+issue.id)).issue.version,1)
  assert.equal((await a.get('/milestones/'+milestone.id)).milestone.version,1)
  console.log('Verified: issue-only and milestone-only projects are counted in mode review; new planning records invalidate confirmation, scoped mode preserves records and shared onboarding remains reachable.')
})
