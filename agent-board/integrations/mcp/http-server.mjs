import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createAgentBoardServer } from './adapter.mjs'

// This endpoint deliberately has no shared board credential or persistent MCP sessions.
// Revocation is checked on every request, including initialization and tool discovery.
export function createCentralMcpServer({boardUrl, allowedHosts, allowedOrigins = [], maxRequests = 32, maxBodyBytes = 262144}) {
  const upstream = new URL(boardUrl)
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash || upstream.pathname !== '/')
    throw new Error('BOARD_URL must be a fixed HTTP(S) origin without credentials or a path')
  if (!allowedHosts?.length) throw new Error('Explicit MCP_ALLOWED_HOSTS is required')
  let active = 0
  const http = createServer(async (req, res) => {
    const fail = (status, message) => { res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'}); res.end(JSON.stringify({error:message})) }
    if (!allowedHosts.includes(req.headers.host)) return fail(403, 'Host not allowed')
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return fail(403, 'Origin not allowed')
    if (req.url !== '/mcp') return fail(404, 'Not found')
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return fail(405, 'Use stateless MCP POST') }
    const match = /^Bearer ([A-Za-z0-9._~+\/-]+=*)$/i.exec(req.headers.authorization || '')
    if (!match || match[1].length > 4096) return fail(401, 'Agent bearer credential required')
    if (active >= maxRequests) { res.setHeader('Retry-After', '1'); return fail(429, 'MCP capacity reached') }
    active++
    let server
    req.setTimeout(15000, () => req.destroy())
    try {
      await (async () => {
        if (!(req.headers['content-type'] || '').split(';')[0].trim().match(/^application\/json$/i)) return fail(415, 'JSON required')
        let size = 0
        const chunks = []
        for await (const chunk of req) {
          size += chunk.length
          if (size > maxBodyBytes) return fail(413, 'MCP body too large')
          chunks.push(chunk)
        }
        // The body deadline must not cut off wait_for_messages, which legitimately waits 25s.
        req.setTimeout(0)
        let body
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail(400, 'Invalid JSON') }
        let identity
        try {
          const response = await fetch(upstream.origin + '/api/v1/whoami', {redirect:'error', headers:{Authorization:'Bearer ' + match[1]}, signal:AbortSignal.timeout(5000)})
          if (response.status === 401 || response.status === 403) return fail(401, 'Agent credential rejected')
          if (!response.ok) return fail(503, 'Board unavailable')
          identity = await response.json()
        } catch { return fail(503, 'Board unavailable') }
        // Operator credentials must never turn a shared network gateway into an impersonation API.
        if (typeof identity.agentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(identity.agentId)) return fail(403, 'Agent identity required')
        if (res.destroyed) return
        server = createAgentBoardServer({remote:true, env:{BOARD_URL:upstream.origin, BOARD_API_TOKEN:match[1], BOARD_AGENT_ID:identity.agentId, BOARD_INBOX_CONSUMER:'remote-default'}})
        const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined, enableJsonResponse:true})
        await server.connect(transport)
        res.setHeader('Cache-Control', 'no-store')
        await transport.handleRequest(req, res, body)
      })()
    } catch {
      if (!res.headersSent && !res.destroyed) fail(500, 'MCP request failed; inspect board state before retrying writes')
      else res.destroy()
    } finally {
      await server?.close().catch(() => {})
      active--
    }
  })
  http.requestTimeout = 15000
  http.headersTimeout = 10000
  return http
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const split = value => (value || '').split(',').map(x => x.trim()).filter(Boolean)
  const server = createCentralMcpServer({boardUrl:process.env.BOARD_URL, allowedHosts:split(process.env.MCP_ALLOWED_HOSTS), allowedOrigins:split(process.env.MCP_ALLOWED_ORIGINS)})
  server.listen(Number(process.env.MCP_PORT || 8090), process.env.MCP_BIND || '127.0.0.1', () => console.error('AgentBoard central MCP listening'))
}
