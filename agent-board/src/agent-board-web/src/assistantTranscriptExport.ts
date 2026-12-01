type TranscriptTurn = {
  id: string; prompt: string; createdAt: string; taskId?: number | null;
  state: {status: string; items: readonly {kind: string; text: string}[]};
}

/** Only explicitly selected public fields belong in a downloaded transcript. */
export function formatLoadedTranscript(agentId: string, turns: readonly TranscriptTurn[], liveIds: ReadonlySet<string>, exportedAt: Date) {
  const timestamp = exportedAt.toISOString()
  const worker = agentId.replace(/[^a-zA-Z0-9_-]+/g,'-').slice(0,60) || 'assistant'
  const filename = `agentboard-${worker}-${timestamp.replace(/[:.]/g,'-')}.txt`
  const ordered = [...turns].sort((a,b)=>{
    const milliseconds = Date.parse(a.createdAt)-Date.parse(b.createdAt)
    if(milliseconds)return milliseconds
    // Preserve the server's sub-millisecond ordering before the ID tie-breaker.
    const fraction = (value:string)=>(value.match(/\.(\d+)/)?.[1] ?? '').padEnd(7,'0').slice(3)
    const af=fraction(a.createdAt),bf=fraction(b.createdAt)
    return af<bf?-1:af>bf?1:a.id<b.id?-1:a.id>b.id?1:0
  })
  const lines = ['AgentBoard — loaded conversation',`Assistant: ${agentId}`,`Exported at: ${timestamp}`,
    `Loaded turns: ${ordered.length}`,
    'Scope: loaded messages only. This is not a complete conversation archive. Older messages may not be loaded; live replies may be incomplete.',
    'Includes user prompts and public assistant text only. Activity, tool output, approval/question payloads and private metadata are excluded.','']
  for(const turn of ordered) {
    const saved = !liveIds.has(turn.id) && ['queued','running','waiting'].includes(turn.state.status)
    lines.push('---',`Turn time: ${turn.createdAt}`,
      ...(turn.taskId != null ? [`Task: #${turn.taskId}`] : []),
      `${saved?'Saved status':'Status'}: ${turn.state.status}`,'','User:',turn.prompt,'','Assistant:',
      turn.state.items.filter(item=>item.kind==='text').map(item=>item.text).join('\n\n'),'')
  }
  return {filename,text:lines.join('\n')}
}
