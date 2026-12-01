import {describe,it,expect} from 'vitest'
import {formatLoadedTranscript} from './assistantTranscriptExport'

const exportedAt=new Date('2026-11-22T18:00:00Z')
const turn=(id:string,createdAt:string)=>({id,createdAt,prompt:'User Grüße 🌿',taskId:42,
  state:{status:'completed',items:[{kind:'text',text:'**Public reply**'},{kind:'text',text:'第二段'}]}})

describe('loaded transcript formatter',()=>{
  it('preserves Unicode and chronological microsecond order without mutating loaded rows',()=>{
    const a=turn('z','2026-11-22T17:00:00.000001Z'),b=turn('a','2026-11-22T17:00:00.000002Z')
    const input=[b,a],result=formatLoadedTranscript('worker-1',input,new Set(),exportedAt)
    expect(result.text.indexOf(a.createdAt)).toBeLessThan(result.text.indexOf(b.createdAt))
    expect(input).toEqual([b,a]);expect(result.text).toContain('User Grüße 🌿')
    expect(result.text).toContain('**Public reply**\n\n第二段');expect(result.text).toContain('Task: #42')
    expect(result.text).toContain('Assistant: worker-1');expect(result.text).toContain('Exported at: 2026-11-22T18:00:00.000Z')
    expect(result.text).toContain('Loaded turns: 2');expect(result.text).toContain('not a complete conversation archive')
    console.log('Verified: transcript preserves Unicode/public text, timestamp precision, chronological order and loaded-only disclosure.')
  })
  it('allowlists public fields and labels only historical active states as saved',()=>{
    const row={...turn('hidden-turn-id','2026-11-22T17:00:00Z'),principal:'private-account',workspace:'private-workspace',token:'secret-token',
      state:{status:'waiting',error:'private-error',config:'secret-config',items:[
        {kind:'text',text:'Visible answer',secret:'hidden-text-metadata'},
        ...['activity','approval','question','tool'].map(kind=>({kind,text:`hidden-${kind}-payload`}))]}}
    const saved=formatLoadedTranscript('worker-1',[row],new Set(),exportedAt).text
    expect(saved).toContain('Saved status: waiting');expect(saved).toContain('Visible answer')
    for(const secret of ['hidden-turn-id','private-account','private-workspace','secret-token','private-error','secret-config','hidden-text-metadata','hidden-activity-payload','hidden-approval-payload','hidden-question-payload','hidden-tool-payload'])expect(saved).not.toContain(secret)
    expect(formatLoadedTranscript('worker-1',[row],new Set([row.id]),exportedAt).text).toContain('\nStatus: waiting')
    console.log('Verified: explicit export fields exclude private metadata and non-text payloads; historical active status is labeled saved.')
  })
  it.each(['../../CON:<bad>|?*\\\nworker','🌿'.repeat(100),'a'.repeat(500)])('bounds unsafe worker filenames (%s)',agent=>{
    const result=formatLoadedTranscript(agent,[],new Set(),exportedAt)
    expect(result.filename).toMatch(/^agentboard-[a-zA-Z0-9_-]+-2026-11-22T18-00-00-000Z\.txt$/)
    expect(result.filename.length).toBeLessThan(110)
    expect(result.text).toContain('Loaded turns: 0')
    console.log('Verified: filename is bounded, path-free and safe for local download.')
  })
})
