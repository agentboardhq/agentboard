import test from 'node:test'
import assert from 'node:assert/strict'
import {admin,newAgent,uid,waitForReady} from './helpers.mjs'
test('starter wiki selection requires admin, rejects stale changes, and leaves page content unchanged',async()=>{
 await waitForReady();const a=admin(),path='starter-'+uid(),agent=await newAgent(a,'starter-reader')
 await a.expect(200,'/wiki/page','PUT',{path,title:'Starter candidate',markdown:'Review this content',updatedBy:'test',expectedVersion:0})
 const endpoint='/wiki/starter-selection',url=endpoint+'?path='+path
 assert.equal((await a.get(url)).included,false)
 assert.equal((await a.get(endpoint+'?path=onboarding')).included,true)
 await a.expect(400,endpoint,'PUT',{included:true,expectedRevision:0})
 await agent.api.expect(403,endpoint,'PUT',{path,included:true,expectedRevision:0})
 await a.expect(200,endpoint,'PUT',{path,included:true,expectedRevision:0})
 await a.expect(409,endpoint,'PUT',{path,included:false,expectedRevision:0})
 assert.equal((await a.get('/wiki/page?path='+path)).version,1)
 assert.ok((await a.get(endpoint+'/export')).paths.includes(path))
 assert.ok((await agent.api.get(endpoint+'/included')).paths.includes(path))
 assert.ok((await agent.api.get(endpoint+'/included')).paths.includes('onboarding'))
 await a.expect(200,endpoint,'PUT',{path,included:false,expectedRevision:1})
 assert.ok(!(await a.get(endpoint+'/export')).paths.includes(path))
 assert.ok(!(await agent.api.get(endpoint+'/included')).paths.includes(path))
 assert.equal((await a.get('/wiki/page?path='+path)).markdown,'Review this content')
 console.log('Verified: admin selection is separate from content, stale writes fail, and export selection follows the checkbox.')
})
