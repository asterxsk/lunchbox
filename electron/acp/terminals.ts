// Lifecycle and bounded UTF-8 output buffering adapted from T3 Code's clientTerminals.ts
// (MIT, Copyright (c) 2026 T3 Tools Inc.). See licenses/t3code.txt.
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type * as acp from '@agentclientprotocol/sdk'
import type { Input } from '../agents'
import type { Update } from '../agents/parse'
import { inside } from '../agents/bench'
import { env, launch, stop } from '../system'
import { decide } from '../policy'

type Terminal = {
  child: ReturnType<typeof launch>
  output: Buffer
  limit: number
  truncated: boolean
  exit?: acp.TerminalExitStatus
  done: Promise<acp.WaitForTerminalExitResponse>
}

export function clientTerminals(input: Input, signal: AbortSignal, onUpdate: (u: Update) => void) {
  const terminals = new Map<string, Terminal>()
  let creating = 0
  const dispose = () => { for (const t of terminals.values()) stop(t.child); terminals.clear() }
  signal.addEventListener('abort', dispose, { once: true })
  const active = () => { if (signal.aborted) throw new Error('Stopped') }
  const get = (id: string) => { active(); const t = terminals.get(id); if (!t) throw new Error('Unknown terminal'); return t }
  return {
    async create(p: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse> {
      active()
      if (terminals.size + creating >= 16) throw new Error('Too many active ACP terminals')
      if (input.access === 'plan') throw new Error('Plan mode does not allow terminal execution')
      creating++
      try {
        const requested = p.cwd ?? input.cwd
        const cwd = input.access === 'full' ? resolve(requested) : inside(input.cwd, requested)
        const command = [p.command, ...(p.args ?? [])].map((s) => JSON.stringify(s)).join(' ')
        const verdict = decide(input.access, command, cwd, input.cwd, new Set())
        if (verdict.decision === 'deny') throw new Error(`Terminal execution refused: ${verdict.reason}`)
        // ACP cannot tie a terminal to a permission grant. Ask for its actual command instead
        // of letting approval of an unrelated tool grant execution to the entire session.
        if (input.access !== 'full' && !await input.permission?.(`Run ${command} in ${cwd}${p.env?.length ? ` with environment overrides: ${p.env.map((v) => v.name).join(', ')}` : ''}`)) throw new Error('Terminal execution declined')
        active()
        if (input.access !== 'full' && inside(input.cwd, requested) !== cwd) throw new Error('Terminal folder changed')
        const environment = { ...await env(), ...Object.fromEntries((p.env ?? []).map((v) => [v.name, v.value])) }
        active()
        const executable = /[\\/]/.test(p.command) && !isAbsolute(p.command) ? resolve(cwd, p.command) : p.command
        const child = launch(executable, p.args ?? [], { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
        const limit = Math.max(1, Math.min(8 * 1024 * 1024, Math.floor(p.outputByteLimit ?? 4 * 1024 * 1024)))
        const terminalId = randomUUID()
        const t: Terminal = { child, limit, truncated: false, output: Buffer.alloc(0), done: Promise.resolve({}) }
        const take = (chunk: Buffer) => {
          t.output = Buffer.concat([t.output, chunk])
          if (t.output.byteLength > t.limit) {
            let start = t.output.byteLength - t.limit
            while (start < t.output.length && (t.output[start] & 0xc0) === 0x80) start++
            t.output = t.output.subarray(start)
            t.truncated = true
          }
        }
        child.stdout!.on('data', take)
        child.stderr!.on('data', take)
        t.done = new Promise((ok) => {
          let ended = false
          const finish = (exit: acp.TerminalExitStatus) => {
            if (ended) return
            ended = true
            t.exit = exit
            onUpdate({ acts: [{ t: 'cmd', command, exit: exit.exitCode ?? null, out: t.output.toString('utf8') }] })
            ok(exit)
          }
          child.once('error', (e) => { take(Buffer.from(e.message)); finish({ exitCode: 1 }) })
          child.once('close', (exitCode, signal) => finish({ exitCode, signal }))
          // Descendants can keep stdout open after the executable exits.
          child.once('exit', (exitCode, signal) => { const timer = setTimeout(() => finish({ exitCode, signal }), 1000); timer.unref() })
        })
        terminals.set(terminalId, t)
        return { terminalId }
      } finally { creating-- }
    },
    output(p: acp.TerminalOutputRequest): acp.TerminalOutputResponse {
      const t = get(p.terminalId)
      return { output: t.output.toString('utf8'), truncated: t.truncated, exitStatus: t.exit }
    },
    wait(p: acp.WaitForTerminalExitRequest) { return get(p.terminalId).done },
    kill(p: acp.KillTerminalRequest) { stop(get(p.terminalId).child); return {} },
    release(p: acp.ReleaseTerminalRequest) { const t = get(p.terminalId); stop(t.child); terminals.delete(p.terminalId); return {} },
    dispose() { signal.removeEventListener('abort', dispose); dispose() },
  }
}
