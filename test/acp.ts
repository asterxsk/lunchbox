import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runAcp } from '../electron/acp/client'
import { acpPermissionDisposition } from '../electron/policy'
import { antigravityQuota, openCodeQuota, resolveQuota } from '../electron/quota'
import { fullWindows } from '../electron/limits'
import type { Access, Connector } from '../shared/types'

const fixture = join(process.cwd(), 'test/fake-acp.mjs')
const config: Connector = { id: 'test-acp', name: 'Test ACP', kind: 'acp', command: process.execPath }
const root = () => mkdtempSync(join(tmpdir(), 'lunchbox-acp-'))
const input = (cwd: string, access: Access = 'plan') => ({ cwd, access, prompt: 'Say hello', system: 'Be concise' })

test('ACP: v2 waits for idle, folds message snapshots and counts cumulative cost once', { timeout: 10000 }, async () => {
  const cwd = root()
  const r = await runAcp(config, process.execPath, [fixture, 'v2', cwd], { ...input(cwd), session: 'fake-session', meter: { cost: 0.2, rows: {} } }, () => {}).done
  assert.equal(r.error, undefined)
  assert.equal(r.text, 'Hello ACP')
  assert.ok(Math.abs(r.usage.cost - 0.3) < 1e-10)
  assert.equal(r.usage.input, 0, 'context occupancy is not consumed tokens')
  assert.equal(r.session, 'fake-session')
  const calls = readFileSync(join(cwd, 'calls.jsonl'), 'utf8').trim().split('\n').map((s) => JSON.parse(s))
  assert.ok(calls.some((c) => c.method === 'session/resume'))
  assert.equal(calls.filter((c) => c.method === 'session/prompt').length, 1)
})

test('ACP: auto negotiates down to v1 without sending the prompt twice', { timeout: 10000 }, async () => {
  const cwd = root()
  const r = await runAcp(config, process.execPath, [fixture, 'v1', cwd], input(cwd), () => {}).done
  assert.equal(r.error, undefined)
  assert.equal(r.text, 'Hello ACP')
  const calls = readFileSync(join(cwd, 'calls.jsonl'), 'utf8').trim().split('\n').map((s) => JSON.parse(s))
  assert.deepEqual(calls.filter((c) => c.method === 'initialize').map((c) => c.params.protocolVersion), [2, 1])
  assert.equal(calls.filter((c) => c.method === 'session/prompt').length, 1)
})

test('ACP: Plan refuses edits, Ask uses the existing prompt, Auto approves workspace edits', { timeout: 10000 }, async () => {
  const cwd = root()
  let asked = 0
  for (const access of ['plan', 'ask', 'workspace'] as const) {
    const r = await runAcp(config, process.execPath, [fixture, 'permission', cwd], { ...input(cwd, access), permission: async () => { asked++; return true } }, () => {}).done
    assert.equal(r.error, undefined)
    assert.equal(r.text, access === 'plan' ? 'no' : 'yes')
  }
  assert.equal(asked, 1)
  const blocked = await runAcp(config, process.execPath, [fixture, 'blocked', cwd], input(cwd, 'full'), () => {}).done
  assert.equal(blocked.text, 'no', 'Full access still respects Lunchbox permanent command blocks')
  const shadow = await runAcp(config, process.execPath, [fixture, 'shadow', cwd], { ...input(cwd, 'workspace'), permission: async () => { asked++; return true } }, () => {}).done
  assert.equal(shadow.text, 'yes')
  assert.equal(asked, 2, 'a permission request cannot hide an outside path announced earlier')
})

test('ACP: quota failure preserves partial output and reset, process death finishes the turn', { timeout: 10000 }, async () => {
  const cwd = root()
  const r = await runAcp(config, process.execPath, [fixture, 'limit', cwd], input(cwd), () => {}).done
  assert.match(r.error!, /Usage limit reached/)
  assert.equal(r.text, 'Hello ACP')
  assert.equal(r.usage.cost, 0.5, 'failed turns retain reported cost')
  assert.ok(r.limit && r.limit.until > Date.now())
  const dead = await runAcp(config, process.execPath, [fixture, 'die', cwd], input(cwd), () => {}).done
  assert.match(dead.error!, /closed/)
})

test('ACP: stopping before setup cannot leave a running turn', { timeout: 10000 }, async () => {
  const cwd = root()
  const running = runAcp(config, process.execPath, [fixture, 'hang', cwd], input(cwd), () => {})
  running.stop()
  assert.equal((await running.done).error, 'Stopped')
})

test('ACP: Stop cancels work after a v2 acknowledgement', { timeout: 10000 }, async () => {
  const cwd = root()
  let ready!: () => void
  const started = new Promise<void>((ok) => { ready = ok })
  const running = runAcp(config, process.execPath, [fixture, 'hang', cwd], input(cwd), (u) => { if (u.delta) ready() })
  await started
  running.stop()
  const r = await running.done
  assert.equal(r.error, 'Stopped')
  assert.equal(r.text, 'Waiting')
})

test('ACP policy: unknown edits, moved files outside the root and symlinks cannot auto-approve', () => {
  const cwd = root(), outside = root()
  const policy = { runtimeMode: 'auto-accept-edits' as const, cwd }
  const disposition = (toolCall: object) => acpPermissionDisposition(policy, { toolCall })
  assert.equal(disposition({ kind: 'edit', locations: [{ path: join(cwd, 'new.txt') }] }), 'allow')
  assert.equal(disposition({ kind: 'edit' }), 'ask')
  assert.equal(disposition({ kind: 'edit', content: [{ type: 'diff', changes: [{ operation: 'move', oldPath: join(outside, 'old'), path: join(cwd, 'new') }] }] }), 'ask')
  if (process.platform !== 'win32') {
    mkdirSync(join(outside, 'actual'))
    symlinkSync(join(outside, 'actual'), join(cwd, 'link'))
    assert.equal(disposition({ kind: 'edit', locations: [{ path: join(cwd, 'link/new') }] }), 'ask')
  }
})

test('quota: OpenCode Go is model scoped; Antigravity pools stay separate; stale probes retain time', () => {
  const resetsAt = new Date(Date.now() + 60000).toISOString()
  const go = openCodeQuota({ usage: { rolling: { percent: 100, resetsAt }, weekly: { percent: 20, resetsAt }, monthly: { percent: NaN, resetsAt } } })
  assert.equal(go.windows.length, 2)
  assert.equal(fullWindows(go, 'anthropic/claude-sonnet').length, 0)
  assert.equal(fullWindows(go, 'opencode-go/glm').length, 1)
  const agy = antigravityQuota(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.13, reset_time: resetsAt }, { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: resetsAt }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.08, reset_time: resetsAt }, { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
  ] } } }))
  assert.deepEqual(agy.windows.map((w) => w.label), ['Gemini · Week', 'Gemini · 5h', 'Claude & GPT · Week', 'Claude & GPT · 5h'])
  assert.equal(fullWindows(agy, 'gemini-pro').length, 1)
  assert.equal(fullWindows(agy, 'claude-sonnet').length, 0)
  assert.equal(agy.windows[3].resets, undefined)
  const stale = resolveQuota(agy, { agent: 'antigravity', at: Date.now() + 5000, windows: [], error: 'offline' })
  assert.equal(stale.at, agy.at)
  assert.equal(stale.stale, true)
  assert.equal(antigravityQuota('{broken').windows.length, 0)
})

test('ACP terminals: permissions, UTF-8 output bounds and release use actual process results', { timeout: 10000 }, async () => {
  const { clientTerminals } = await import('../electron/acp/terminals')
  const cwd = root()
  const ctl = new AbortController()
  const readonly = clientTerminals(input(cwd), ctl.signal, () => {})
  await assert.rejects(readonly.create({ sessionId: 's', command: process.execPath }), /Plan mode/)
  readonly.dispose()
  let asked = 0
  const terminal = clientTerminals({ ...input(cwd, 'workspace'), permission: async () => { asked++; return true } }, ctl.signal, () => {})
  try {
    const { terminalId } = await terminal.create({ sessionId: 's', command: process.execPath, args: ['-e', "process.stdout.write('é'.repeat(200))"], outputByteLimit: 3 })
    assert.equal((await terminal.wait({ sessionId: 's', terminalId })).exitCode, 0)
    const output = terminal.output({ sessionId: 's', terminalId })
    assert.ok(Buffer.byteLength(output.output) <= 3)
    assert.ok(!output.output.includes('\ufffd'), 'truncation preserves UTF-8 boundaries')
    assert.equal(output.truncated, true)
    assert.equal(asked, 1)
    terminal.release({ sessionId: 's', terminalId })
    assert.throws(() => terminal.output({ sessionId: 's', terminalId }), /Unknown terminal/)
  } finally { terminal.dispose() }
})
