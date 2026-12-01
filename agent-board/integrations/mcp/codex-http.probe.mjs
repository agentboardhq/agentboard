// Opt-in installed-client probe: isolated configuration, synthetic token, no model turn.
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {mkdtemp, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import assert from 'node:assert/strict'
import {createCentralMcpServer} from './http-server.mjs'

const board = createServer((req,res) => {
  res.setHeader('Content-Type','application/json')
  if (req.headers.authorization !== 'Bearer synthetic-probe') {res.writeHead(401); return res.end('{}')}
  res.end(JSON.stringify({agentId:'codex-probe'}))
})
await new Promise(r=>board.listen(0,'127.0.0.1',r))
const hosts = ['placeholder']
const gateway = createCentralMcpServer({boardUrl:`http://127.0.0.1:${board.address().port}`,allowedHosts:hosts})
await new Promise(r=>gateway.listen(0,'127.0.0.1',r))
hosts[0] = `127.0.0.1:${gateway.address().port}`
const home = await mkdtemp(join(tmpdir(),'agentboard-codex-probe-'))
await writeFile(join(home,'config.toml'),`[mcp_servers.agentboard_probe]\nurl = "http://${hosts[0]}/mcp"\nbearer_token_env_var = "AGENTBOARD_PROBE_TOKEN"\n`)
const child = spawn(process.env.CODEX_PROBE_BIN || 'codex', ['app-server','--stdio'], {
  env:{...process.env,CODEX_HOME:home,AGENTBOARD_PROBE_TOKEN:'synthetic-probe'}, stdio:['pipe','pipe','pipe'],windowsHide:true,
})
let id = 0
const pending = new Map()
child.stderr.resume()
const lines = createInterface({input:child.stdout})
lines.on('line', line => {
  let value
  try {value=JSON.parse(line)} catch {return}
  const callback=pending.get(value.id)
  if (callback) {pending.delete(value.id); value.error ? callback.reject(new Error(JSON.stringify(value.error))) : callback.resolve(value.result)}
})
const rpc = (method,params) => new Promise((resolve,reject) => {
  const requestId=++id
  const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('Codex probe timed out: '+method))},30000)
  pending.set(requestId,{resolve:x=>{clearTimeout(timer);resolve(x)},reject:e=>{clearTimeout(timer);reject(e)}})
  child.stdin.write(JSON.stringify({id:requestId,method,params})+'\n')
})
try {
  await rpc('initialize',{clientInfo:{name:'agentboard-compatibility',version:'1'},capabilities:{experimentalApi:true}})
  child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n')
  const result=await rpc('mcpServerStatus/list',{serverName:'agentboard_probe'})
  const server=result.data?.find(x=>x.name==='agentboard_probe')
  assert.ok(server,'Codex returned the isolated server')
  assert.ok(Object.keys(server.tools || {}).some(x=>x.includes('whoami')),'Codex discovered authenticated remote tools')
  console.log('Verified: installed Codex app-server discovers authenticated central MCP tools without a model turn or changes to user settings')
} finally {
  child.stdin.end()
  child.kill()
  lines.close()
  await Promise.all([new Promise(r=>gateway.close(r)),new Promise(r=>board.close(r))])
}
