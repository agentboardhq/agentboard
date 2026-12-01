// Tests for the AgentBoard mod (register.ts), against a fake engine `$` and a scripted board.
//
// Run: node --experimental-strip-types --test hooks/register.test.mjs   (Node 22.6+; plain `node --test`
// from Node 23.6, which strips types by default). The module imports only types from 'claude-code', which
// stripping erases, so it loads as it is shipped -- no build step to drift from the source.
//
// What these guard is the property the engine cannot show by itself: NO ADDRESSED WORK IS EVER LOST.
// A prompt the engine refuses, a board call failing halfway through a check, work arriving while a prompt
// waits -- each must end with the work announced by some later prompt, not with it behind the cursor.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from './register.ts'

const ME = 'agent-under-test', HUMAN = 'human:00000000-0000-0000-0000-000000000001', OP = 'operator'

// `wakeSenders` is this host's list; the default here is `operator`, the one a single-user board's owner
// configures, so the older tests below keep exercising what they were written for.
// `options` replaces them whole, for the one test about what an unconfigured plugin does.
function harness({ isAdmin = false, wakeSenders = OP, options } = {}) {
  // `calls` records every board call, so a test can see what each read asked for. The fake ignores
  // responseMode and always answers in full -- which is exactly an adapter from before #516.
  const board = { messages: [], tasks: [], failNext: new Map(), calls: [] }
  const store = new Map()
  const prompts = []
  let every = null
  const handlers = []
  const answer = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  const $ = {
    mcp: {
      connect: async () => ({ isConnected: true, server: 'agentboard' }),
      call: async (server, tool, args = {}) => {
        board.calls.push({ tool, args })
        if (board.failNext.get(tool)) { board.failNext.set(tool, board.failNext.get(tool) - 1); return { isError: true, content: [{ text: `${tool} refused` }] } }
        if (tool === 'whoami') return answer({ agentId: ME, isAdmin })
        if (tool === 'read_messages') {
          if (args.beforeId) return answer({ items: board.messages.slice(-1), nextCursor: 0, hasMore: false })
          const after = board.messages.filter(m => m.id > args.afterId && (m.recipient === args.recipient || m.recipient === null))
          const page = after.slice(0, args.limit)
          return answer({ items: page, nextCursor: page.at(-1)?.id ?? args.afterId, hasMore: after.length > page.length })
        }
        if (tool === 'list_tasks') return answer({ items: board.tasks.filter(t => t.assignee === args.assignee) })
        if (tool === 'heartbeat_task') return answer({ ...board.tasks.find(t => t.id === args.id) })
        throw new Error('unexpected tool ' + tool)
      },
    },
    store: { get: async k => structuredClone(store.get(k)), set: async (k, v) => { store.set(k, structuredClone(v)) } },
    clock: { now: async () => Date.parse('2026-10-05T08:00:00Z'), every: (ms, fn) => { every = fn } },
    session: { surfaces: async () => ['desktop'], id: async () => 'session-1', model: async () => 'session-model' },
    prompt: { submit: ({ text }) => new Promise((resolve, reject) => prompts.push({ text, resolve, reject })) },
    ui: { status: () => {} },
    tool: { register: async () => {} },
  }
  register((event, filterOrFn, maybeFn) => handlers.push({ event, filter: maybeFn ? filterOrFn : null, fn: maybeFn ?? filterOrFn }), options ?? { wakeSenders })
  const start = handlers.find(h => h.event === 'session.start').fn
  const toolCall = handlers.find(h => h.event === 'tool.call' && !h.filter).fn
  let nextId = 900
  return {
    board, store, prompts, $,
    // A message as the board returns it since #492: `principal` is the credential that wrote it and
    // `givesWork` the board's answer for this reader. The sender label is what the operator types -- here,
    // the legacy human id, so a test that passes is not passing on the label.
    message: (principal, recipient = ME, givesWork = true) => {
      const sender = principal === OP ? HUMAN : principal?.startsWith('agent:') ? principal.slice(6) : principal ?? HUMAN
      const m = { id: ++nextId, sender, recipient, principal, givesWork }; board.messages.push(m); return m.id
    },
    task: (assignedBy, givesWork = true) => {
      const t = { id: ++nextId, assignee: ME, createdBy: 'someone', state: 'claimed', leaseExpiresAt: '2099-01-01T00:00:00Z', assignedBy, givesWork }
      board.tasks.push(t); return t.id
    },
    start: () => start($, {}, async () => ({})),
    // The timer callback launches a check without awaiting it; the fake board answers at once, so one
    // macrotask turn is enough for that check to finish.
    check: async () => { every(); await new Promise(r => setTimeout(r, 20)) },
    settle: () => new Promise(r => setTimeout(r, 20)),
    status: async () => JSON.parse((await handlers.find(h => h.filter?.tool === 'mcp__agentboard__status').fn($, {}, null)).result),
    toolCall: (e, next = async call => ({ call })) => toolCall($, e, next),
  }
}
const named = prompt => [...prompt.text.matchAll(/\^(\d+)/g)].map(m => Number(m[1]))

test('a message from an allowed principal starts a turn naming its id, and only that principal does', async () => {
  const h = harness()
  await h.start()
  const wanted = h.message(OP)
  h.message('human:someone-else'); h.message(OP, null); h.message('agent:' + ME)
  await h.check()
  assert.equal(h.prompts.length, 1)
  assert.deepEqual(named(h.prompts[0]), [wanted], 'other senders, broadcasts and its own messages start nothing')
  assert.match(h.prompts[0].text, /contains no text from the board/)
  console.log('Verified: only an addressed message from the allowlisted principal wakes the session.')
})

test('a prompt the engine refuses keeps its work queued, and the next check retries it', async () => {
  const h = harness()
  await h.start()
  const id = h.message(OP)
  await h.check()
  h.prompts[0].reject(new Error('session closing'))
  await h.settle()
  assert.equal((await h.status()).wakeFailures, 1)
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [id], 'refused work is still queued')
  await h.check()
  assert.equal(h.prompts.length, 2)
  assert.deepEqual(named(h.prompts[1]), [id], 'and the next check announces it again')
  console.log('Verified: a rejected prompt loses nothing; its work is retried by the next check.')
})

test('a prompt call that throws synchronously does not silence every later wake', async () => {
  const h = harness()
  await h.start()
  const id = h.message(OP)
  const submit = h.$.prompt.submit
  h.$.prompt.submit = () => { throw new Error('engine refused synchronously') }
  await h.check()
  assert.equal((await h.status()).wakeFailures, 1)
  h.$.prompt.submit = submit
  await h.check()
  assert.equal(h.prompts.length, 1, 'the next check can still wake the session')
  assert.deepEqual(named(h.prompts[0]), [id])
  console.log('Verified: a throwing submit is counted, clears the in-flight flag, and its work is retried.')
})

test('work stays queued until its prompt starts, and leaves the queue only after', async () => {
  const h = harness()
  await h.start()
  const first = h.message(OP)
  await h.check()
  const second = h.message(OP)
  await h.check()
  assert.equal(h.prompts.length, 1, 'no second prompt while the first still waits behind a busy turn')
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [first, second], 'both are held, nothing cleared early')
  h.prompts[0].resolve()
  await h.settle()
  await h.check()
  assert.equal(h.prompts.length, 2)
  assert.deepEqual(named(h.prompts[1]), [second], 'the started prompt\'s work is gone; the newer work is announced')
  h.prompts[1].resolve()
  await h.settle()
  await h.check()
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [])
  assert.equal(h.prompts.length, 2, 'and nothing is announced twice once delivered')
  console.log('Verified: a waiting prompt holds its ids; once it starts they leave, and newer work gets the next prompt.')
})

test('a board call failing after messages were read does not move the cursor past them', async () => {
  const h = harness()
  await h.start()
  const cursorBefore = h.store.get(`cursor:${ME}`)
  const id = h.message(OP)
  h.board.failNext.set('list_tasks', 1)
  await h.check()
  assert.equal(h.prompts.length, 0)
  assert.equal(h.store.get(`cursor:${ME}`), cursorBefore, 'the cursor did not advance over unqueued work')
  assert.match((await h.status()).lastError, /list_tasks refused/)
  await h.check()
  assert.deepEqual(named(h.prompts[0]), [id], 'the next check finds the same message and announces it')
  console.log('Verified: a check that fails halfway leaves the cursor behind the work it had not yet queued.')
})

test('the queue is written before the cursor, so a failure between them only repeats work', async () => {
  const h = harness()
  await h.start()
  const id = h.message(OP)
  const set = h.$.store.set
  h.$.store.set = async (k, v) => { if (k === `cursor:${ME}`) throw new Error('disk full'); return set(k, v) }
  await h.check()
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [id], 'the work reached the queue before the cursor write failed')
  assert.equal(h.prompts.length, 0, 'the failed check started nothing')
  h.$.store.set = set
  await h.check()
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [id], 'found again behind the old cursor, and held once')
  assert.equal(h.prompts.length, 1)
  assert.deepEqual(named(h.prompts[0]), [id], 'and announced once')
  console.log('Verified: a failed cursor write leaves the work queued, and re-finding it does not duplicate it.')
})

test('an admin credential never wakes the session', async () => {
  const h = harness({ isAdmin: true })
  await h.start()
  h.message(OP)
  await h.check()
  assert.equal(h.prompts.length, 0)
  assert.equal((await h.status()).agent, null)
  console.log('Verified: an operator token is refused as an identity to wake for.')
})

test('board writes carry the session model and harness over what the model typed; subagents and other tools are untouched', async () => {
  const h = harness()
  await h.start()
  const prefix = 'mcp__plugin_agentboard_agentboard__'
  const main = await h.toolCall({ tool: prefix + 'post_message', body: 'x', meta: { model: 'typed-model', harness: 'typed', inputTokens: 5 } })
  assert.deepEqual(main.call.meta, { model: 'session-model', harness: 'claude-code', inputTokens: 5 })
  const sub = await h.toolCall({ tool: prefix + 'post_message', body: 'x', agentId: 'sub-1', meta: { model: 'sub-model' } })
  assert.deepEqual(sub.call.meta, { model: 'sub-model' }, 'a subagent may run another model, which the mod cannot read')
  const read = await h.toolCall({ tool: prefix + 'read_messages', channel: 'c' })
  assert.equal(read.call.meta, undefined, 'a tool without a meta parameter is never given one')
  console.log('Verified: main-loop writes carry harness evidence; subagent calls and non-writes go as sent.')
})

// BOTH SIDES DECIDE (#492 §5, ^946). The board's givesWork and this host's exact list must agree, and when
// they do not, the status says which one said no -- the answer to "why didn't it wake?".
test('a turn starts only when the board says givesWork AND the principal is on this host list; refusals name the side', async () => {
  const h = harness({ wakeSenders: 'operator,agent:peer' })
  await h.start()
  const both = h.message(OP)
  const boardNo = h.message(OP, ME, false)
  const hostNo = h.message('agent:stranger')
  const old = h.message(null)
  await h.check()
  assert.deepEqual(named(h.prompts[0]), [both], 'only the item both sides allow')
  const refusals = (await h.status()).recentRefusals
  assert.deepEqual(refusals.map(r => [r.id, r.by]), [[boardNo, 'board'], [hostNo, 'host'], [old, 'unverified']])
  console.log('Verified: board-only and host-only allowances start nothing; each refusal is reported by its side.')
})

test('the workspace token writing a human name wakes nothing: the label is not the principal', async () => {
  const h = harness({ wakeSenders: HUMAN + ',' + OP })
  await h.start()
  // Posted with the workspace token under Example Human's label, to an agent whose board list does not allow it.
  const spoof = h.message(OP, ME, false)
  await h.check()
  assert.equal(h.prompts.length, 0, 'a human id on the host list matches nothing: no row carries it as a principal')
  assert.deepEqual((await h.status()).recentRefusals.map(r => [r.id, r.by]), [[spoof, 'board']])
  console.log('Verified: a spoofed human label cannot satisfy the gate; the board refused the operator.')
})

test('the legacy default matches nothing, and the status shows its migration as old and new values without applying it', async () => {
  const configured = `${HUMAN}, agent:peer, human:*`
  const h = harness({ wakeSenders: configured })
  await h.start()
  h.message(OP)
  await h.check()
  assert.equal(h.prompts.length, 0, 'not aliased to operator')
  const status = await h.status()
  assert.deepEqual(status.wakeSenders, ['agent:peer'], 'only exact principals are matched')
  assert.deepEqual(status.ignoredEntries.map(e => e.entry), [HUMAN, 'human:*'])
  assert.match(status.ignoredEntries[0].reason, /legacy entry requires explicit migration to operator/)
  assert.match(status.ignoredEntries[1].reason, /wildcards are not matched/)
  assert.equal(status.migration.from, configured, 'the old value, exactly as configured')
  assert.equal(status.migration.to, 'operator,agent:peer,human:*', 'the new value: the one entry swapped, the rest kept')
  assert.match(status.migration.how, /allow `operator` on this agent's work-giver list/)
  console.log('Verified: legacy entry and wildcard ignored and reported; migration shown as from/to, nothing rewritten.')
})

test('with nothing configured, nothing wakes the session, and the status line says so', async () => {
  for (const options of [{}, { wakeSenders: '' }]) {
    const h = harness({ options })
    const lines = []
    h.$.ui.status = line => lines.push(line)
    await h.start()
    h.message(OP)
    await h.check()
    assert.equal(h.prompts.length, 0, `options ${JSON.stringify(options)}`)
    assert.match(lines.at(-1), /wakeSenders empty: nothing wakes this session/)
    assert.equal((await h.status()).migration, null)
  }
  console.log('Verified: the default is empty, wakes nothing, and says so on the status line.')
})

test('a task wakes by who assigned it, not who created it, and never for work the agent took itself', async () => {
  const h = harness({ wakeSenders: OP })
  await h.start()
  const given = h.task(OP)
  h.task('agent:' + ME)
  const stranger = h.task('agent:stranger')
  await h.check()
  assert.equal(h.prompts.length, 1)
  assert.match(h.prompts[0].text, new RegExp(`#${given}\\b`))
  assert.doesNotMatch(h.prompts[0].text, new RegExp(`#${stranger}\\b`))
  assert.deepEqual((await h.status()).recentRefusals.map(r => [r.kind, r.id, r.by]), [['task', stranger, 'host']])
  console.log('Verified: assignedBy decides; a self-claim is not news; a stranger assignment is refused by the host.')
})

test('work allowed when found but refused by the board before its turn starts leaves the queue instead of waking', async () => {
  const h = harness({ wakeSenders: OP })
  await h.start()
  const id = h.message(OP)
  await h.check()
  h.prompts[0].reject(new Error('session busy closing'))
  await h.settle()
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [id], 'refused prompt: the work is still queued')
  h.board.messages.find(m => m.id === id).givesWork = false
  await h.check()
  assert.equal(h.prompts.length, 1, 'no second prompt for work the board no longer allows')
  assert.deepEqual(h.store.get(`pending:${ME}`).messages, [], 'it left the queue')
  assert.deepEqual((await h.status()).recentRefusals.map(r => [r.id, r.by]), [[id, 'board']])
  console.log('Verified: a queued item is re-asked before the next wake, and a revocation since stops it.')
})

// #516: every polling read asks for the summary -- the baseline, the inbox pages, the held-task listing and
// the re-check of queued work -- and an adapter that answers in full (this fake, like any adapter before
// #516) changes nothing, because the gate reads only fields both shapes carry.
test('every polling read asks for the summary, and a full answer from an older adapter works the same', async () => {
  const h = harness({ wakeSenders: OP })
  await h.start()
  const id = h.message(OP)
  await h.check()
  h.prompts[0].reject(new Error('busy'))
  await h.settle()
  await h.check()
  const reads = h.board.calls.filter(c => c.tool === 'read_messages' || c.tool === 'list_tasks')
  const kinds = new Set(reads.map(c => c.tool + (c.args.beforeId ? ':baseline' : c.args.afterId !== undefined && c.tool === 'read_messages' ? ':page' : '')))
  assert.ok(kinds.has('read_messages:baseline') && kinds.has('read_messages:page') && kinds.has('list_tasks'), [...kinds].join())
  assert.ok(reads.some(c => c.tool === 'read_messages' && c.args.afterId === id - 1), 'the re-check of the queued message was made')
  for (const c of reads) assert.equal(c.args.responseMode, 'summary', `${c.tool} ${JSON.stringify(c.args)}`)
  assert.equal(h.prompts.length, 2, 'and the work still wakes the session, answered in full')
  assert.deepEqual(named(h.prompts[1]), [id])
  console.log(`Verified: all ${reads.length} polling reads (baseline, pages, tasks, re-check) ask for summary; a full reply works unchanged.`)
})
