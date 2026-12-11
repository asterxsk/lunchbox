import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const mode = process.argv[2] || 'v2'
const root = process.argv[3]
let protocol = 2
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const update = (u) => send({ method: 'session/update', params: { sessionId: 'fake-session', update: u } })
let pending
let nextId = 100
async function request(method, params) {
  const id = nextId++
  send({ id, method, params })
  return new Promise((ok) => { pending = { id, ok } })
}
async function receive(req) {
  if (!req.method) { if (pending?.id === req.id) { pending.ok(req); pending = undefined } return }
  const p = req.params
  if (root) appendFileSync(`${root}/calls.jsonl`, JSON.stringify(req) + '\n')
  const reply = (result) => send({ id: req.id, result })
  switch (req.method) {
    case 'initialize':
      protocol = p.protocolVersion
      if (mode === 'v1' && protocol > 1) { send({ id: req.id, error: { code: -32602, message: 'Use ACP v1' } }); break }
      reply(protocol === 2 ? { protocolVersion: 2, info: { name: 'fake', version: '1' }, capabilities: { session: {} } }
        : { protocolVersion: 1, agentInfo: { name: 'fake', version: '1' }, agentCapabilities: { loadSession: true } })
      break
    case 'session/new': reply({ sessionId: 'fake-session' }); break
    case 'session/load': reply({}); break
    case 'session/resume': update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' }); reply({}); break
    case 'session/prompt': {
      if (mode === 'hang') { reply({ messageId: 'user' }); update({ sessionUpdate: 'state_update', state: 'running' }); update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'Waiting' } }); break }
      if (mode === 'die') { reply({ messageId: 'user' }); setImmediate(() => process.exit(1)); break }
      if (protocol === 2) update({ sessionUpdate: 'state_update', state: 'running' })
      if (mode === 'permission' || mode === 'blocked' || mode === 'shadow') {
        const q = { sessionId: 'fake-session', title: 'Edit result.txt', toolCall: { toolCallId: 'edit', kind: 'edit', title: 'Edit result.txt', locations: [{ path: `${root}/result.txt` }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] }
        if (mode === 'shadow') update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', kind: 'edit', locations: [{ path: `${root}/../escape.txt` }] })
        if (protocol === 2) { q.subject = { type: 'tool_call', toolCall: q.toolCall }; delete q.toolCall }
        if (mode === 'blocked') q.subject = { type: 'command', command: 'rm -rf /', cwd: root }
        const response = await request('session/request_permission', q)
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: response.result?.outcome?.optionId || 'cancelled' } })
      } else {
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'Hello ' } })
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'ACP' } })
        if (protocol === 2) update({ sessionUpdate: 'agent_message', messageId: 'answer', content: [{ type: 'text', text: 'Hello ACP' }] })
        update({ sessionUpdate: 'usage_update', used: 32000, size: 100000, cost: { amount: 0.5, currency: 'USD' } })
      }
      if (protocol === 1) reply({ stopReason: 'end_turn' })
      else {
        // Acknowledge before idle. A prompt response alone is not completion in ACP v2.
        reply({ messageId: 'user' })
        update(mode === 'limit' ? { sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code: -32000, message: 'Usage limit reached. Try again in 1 second.' } } : { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
      }
      break
    }
    case 'session/cancel': process.exit(0)
    default: send({ id: req.id, error: { code: -32601, message: 'Method not found' } })
  }
}
createInterface({ input: process.stdin }).on('line', (line) => { receive(JSON.parse(line)).catch((e) => { console.error(e); process.exit(1) }) })
