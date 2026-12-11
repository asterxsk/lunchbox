import { Readable, Writable } from 'node:stream'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, dirname, resolve } from 'node:path'
import * as v1 from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import type { Act, Connector } from '../../shared/types'
import type { Input, Result, Running } from '../agents'
import type { Update } from '../agents/parse'
import { limitOf } from '../agents/parse'
import { inside } from '../agents/bench'
import { acpChangedPathsOfToolCall, acpPermissionDisposition, decide, mergeAcpChangedPaths } from '../policy'
import { env, launch, stop } from '../system'
import { clientTerminals } from './terminals'

// The transport is the official SDK. Policy and session lifecycle are adapted from T3 Code's
// provider-acp backend (MIT); the Electron bridge uses Lunchbox's existing room events and asks.
// Wire objects are validated by the versioned SDK before entering these normalization functions.
type Wire = Record<string, any>
type Peer = { request<Response = Wire>(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<Response>; notify(method: string, params?: unknown): Promise<void> }
const ZERO = { input: 0, output: 0, cached: 0, cost: 0, v: 2 as const }
const VARIANT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'thinking', 'on']
const THINKING_EFFORT_SUFFIX = /-thinking-(none|minimal|low|medium|high|xhigh|max|ultra)$/i
const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max|ultra)$/i
const NO_THINKING_SUFFIX = /-(?:no|non)-thinking$/i
const THINKING_SUFFIX = /-thinking$/i
const NAME_VARIANT = /\s*\((off|none|minimal|low|medium|high|extra\s+high|xhigh|max|ultra|thinking)\)\s*$/i

export type AcpModelEntry = { id: string; name?: string }
export type AcpModelCatalog = {
  models: string[]
  levels: Map<string, string[]>
  variants: Map<string, Map<string, string>>
  fallbacks: Map<string, string>
  rawToBase: Map<string, string>
  current?: string
  thoughtConfigId?: string
  thoughtLevels: string[]
}

const catalogs = new Map<string, AcpModelCatalog>()
export const acpModels = (id: string) => catalogs.get(id)?.models ?? []
export function clearAcpCatalog(id?: string) {
  if (id) catalogs.delete(id)
  else catalogs.clear()
}

function splitVariant(entry: AcpModelEntry): { base: string; tag: string | null } {
  const id = entry.id
  let m = id.match(THINKING_EFFORT_SUFFIX)
  if (m) return { base: id.slice(0, -m[0].length), tag: m[1].toLowerCase() }
  m = id.match(EFFORT_SUFFIX)
  if (m) return { base: id.slice(0, -m[0].length), tag: m[1].toLowerCase() }
  m = id.match(NO_THINKING_SUFFIX)
  if (m) return { base: id.slice(0, -m[0].length), tag: 'off' }
  m = id.match(THINKING_SUFFIX)
  if (m) return { base: id.slice(0, -m[0].length), tag: 'thinking' }
  if (entry.name) {
    m = entry.name.match(NAME_VARIANT)
    if (m) {
      const raw = m[1].toLowerCase().replace(/\s+/g, '')
      return { base: entry.name.slice(0, -m[0].length).trim(), tag: raw === 'extrahigh' ? 'xhigh' : raw }
    }
  }
  return { base: id, tag: null }
}

const sortLevels = (list: string[]) => [...list].sort((a, b) => {
  const ia = VARIANT_ORDER.indexOf(a), ib = VARIANT_ORDER.indexOf(b)
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
})

export function groupAcpModels(
  entries: (string | AcpModelEntry)[],
  current?: string,
  thoughtConfigId?: string,
  thoughtLevels: string[] = [],
): AcpModelCatalog {
  const seen = new Set<string>()
  const list: AcpModelEntry[] = []
  for (const raw of entries) {
    const entry = typeof raw === 'string' ? { id: raw } : raw
    if (!entry.id || seen.has(entry.id)) continue
    seen.add(entry.id)
    list.push(entry)
  }
  const grouped = new Map<string, { entry: AcpModelEntry; tag: string | null }[]>()
  const byName = new Map<string, { entry: AcpModelEntry; tag: string | null }[]>()
  for (const entry of list) {
    const split = splitVariant(entry)
    // Name-based grouping is only used when the modelId itself has no suffix and matches another entry by display name.
    const usedName = entry.name && split.base === entry.name.replace(NAME_VARIANT, '').trim() && split.base !== entry.id
    if (usedName) {
      const bucket = byName.get(split.base) ?? []
      bucket.push({ entry, tag: split.tag })
      byName.set(split.base, bucket)
    } else {
      const bucket = grouped.get(split.base) ?? []
      bucket.push({ entry, tag: split.tag })
      grouped.set(split.base, bucket)
    }
  }
  // Attach bare display-name siblings (e.g. "Foo" alongside "Foo (Thinking)") to their name group.
  for (const [nameBase, nameBucket] of byName) {
    for (const [base, bucket] of [...grouped]) {
      if (bucket.length === 1 && bucket[0].tag === null && bucket[0].entry.name?.trim() === nameBase) {
        nameBucket.unshift(bucket[0])
        grouped.delete(base)
      }
    }
    grouped.set(nameBase, nameBucket)
  }

  const models: string[] = []
  const levels = new Map<string, string[]>()
  const variants = new Map<string, Map<string, string>>()
  const fallbacks = new Map<string, string>()
  const rawToBase = new Map<string, string>()

  for (const [base, bucket] of grouped) {
    if (bucket.length < 2) {
      const raw = bucket[0].entry.id
      models.push(raw)
      rawToBase.set(raw, raw)
      fallbacks.set(raw, raw)
      continue
    }
    const varMap = new Map<string, string>()
    let bare: string | undefined
    for (const { entry, tag } of bucket) {
      if (tag === null) bare ??= entry.id
      else if (!varMap.has(tag)) varMap.set(tag, entry.id)
    }
    if (bare) {
      const bareKey = !varMap.has('off') ? 'off' : !varMap.has('none') ? 'none' : undefined
      if (bareKey) varMap.set(bareKey, bare)
    }
    if (varMap.size < 2) {
      for (const { entry } of bucket) {
        models.push(entry.id)
        rawToBase.set(entry.id, entry.id)
        fallbacks.set(entry.id, entry.id)
      }
      continue
    }
    // Use the bare model id if available, otherwise the slug base.
    const key = bare ?? base
    const lvls = sortLevels([...varMap.keys()])
    const currentInGroup = current && bucket.some((b) => b.entry.id === current) ? current : undefined
    const fallback = currentInGroup ?? bare ?? varMap.get('medium') ?? varMap.get('high') ?? bucket[0].entry.id
    models.push(key)
    levels.set(key, lvls)
    variants.set(key, varMap)
    fallbacks.set(key, fallback)
    for (const { entry } of bucket) rawToBase.set(entry.id, key)
  }
  return { models, levels, variants, fallbacks, rawToBase, current, thoughtConfigId, thoughtLevels: sortLevels(thoughtLevels) }
}

export function acpEfforts(id: string, model?: string): string[] {
  const cat = catalogs.get(id)
  if (!cat) return []
  const key = model ? (cat.rawToBase.get(model) ?? model) : (cat.current ? (cat.rawToBase.get(cat.current) ?? cat.current) : undefined)
  if (key && cat.levels.has(key)) return cat.levels.get(key)!
  if (cat.thoughtLevels.length) return cat.thoughtLevels
  return []
}

export function resolveAcpSelection(cat: AcpModelCatalog, model?: string, effort?: string): { modelId?: string; thoughtValue?: string } {
  const targetBase = model ? (cat.rawToBase.get(model) ?? model) : (effort && cat.current ? (cat.rawToBase.get(cat.current) ?? cat.current) : undefined)
  if (targetBase && cat.variants.has(targetBase)) {
    const varMap = cat.variants.get(targetBase)!
    if (effort && varMap.has(effort)) return { modelId: varMap.get(effort)! }
    if (model && cat.rawToBase.has(model)) return { modelId: model }
    if (model) return { modelId: cat.fallbacks.get(targetBase)! }
    return {}
  }
  const thoughtValue = effort && cat.thoughtConfigId && cat.thoughtLevels.includes(effort) ? effort : undefined
  return { modelId: model || undefined, thoughtValue }
}

const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0
const textOf = (content: Wire | Wire[] | undefined): string => Array.isArray(content) ? content.map(textOf).join('') : content?.type === 'text' ? String(content.text ?? '') : ''

export function runAcp(config: Connector, executable: string, args: string[], input: Input, onUpdate: (u: Update) => void, probe = false): Running {
  let child: ReturnType<typeof launch> | undefined
  let closeConnection: (() => void) | undefined
  let disconnected: Promise<void> | undefined
  let peer: Peer | undefined
  let sessionId: string | undefined
  let stopped = false
  const ctl = new AbortController()
  const t0 = Date.now()
  const result: Result = { text: '', acts: [], usage: { ...ZERO }, denied: [], ms: 0 }
  const messages = new Map<string, string>()
  const tools = new Map<string, Wire>()
  const recordedTools = new Set<string>()
  let prompting = false
  let complete: ((state: Wire) => void) | undefined
  let idle: Wire | undefined
  let cumulativeCost: number | undefined
  let cap: NodeJS.Timeout | undefined
  let stderr = ''
  const terminals = clientTerminals(input, ctl.signal, (u) => { if (u.acts) result.acts.push(...u.acts); onUpdate(u) })

  const updateText = () => {
    const next = [...messages.values()].join('\n\n')
    // v2 full messages replace chunks, so keep the live text authoritative as well.
    if (next.startsWith(result.text)) onUpdate({ delta: next.slice(result.text.length) })
    else onUpdate({ text: next })
    result.text = next
  }
  const trackTool = (u: Wire) => {
    const id = String(u.toolCallId ?? '')
    if (!id) return
    const tool = { ...tools.get(id), ...u }
    tools.set(id, tool)
    onUpdate({ working: String(tool.title ?? tool.kind ?? 'Working') })
    // Status snapshots can repeat. Record each completed tool only once.
    if (recordedTools.has(id) || !['completed', 'failed'].includes(tool.status)) return
    recordedTools.add(id)
    const command = tool.rawInput?.command
    const content = (tool.content ?? []).map((c: Wire) => textOf(c.content)).join('\n')
    const code = tool.rawOutput?.exitCode ?? tool.rawOutput?.exit_code
    const act: Act = tool.kind === 'execute' && typeof command === 'string'
      ? { t: 'cmd', command, exit: typeof code === 'number' && Number.isInteger(code) ? code : null, out: content }
      : ['edit', 'delete', 'move'].includes(tool.kind)
      ? { t: 'edit', path: String(tool.locations?.[0]?.path ?? tool.rawInput?.path ?? 'File'), change: String(tool.title ?? 'ACP file change') }
      : { t: 'tool', name: String(tool.title ?? tool.kind ?? 'Tool'), detail: content, ok: tool.status !== 'failed' }
    result.acts.push(act)
    onUpdate({ acts: [act] })
  }
  const update = (notification: Wire) => {
    if (!prompting || (sessionId && notification.sessionId !== sessionId)) return
    const u = notification.update
    if (!u) return
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const id = u.messageId ?? 'answer'
        messages.set(id, (messages.get(id) ?? '') + textOf(u.content))
        updateText()
        break
      }
      case 'agent_message':
        if (u.content !== undefined) { messages.set(u.messageId, textOf(u.content)); updateText() }
        break
      case 'tool_call': case 'tool_call_update': trackTool(u); break
      case 'plan': case 'plan_update': {
        const plan = u.plan ?? u
        const id = `plan:${plan.planId ?? 'default'}`
        if (Array.isArray(plan.entries)) messages.set(id, plan.entries.map((e: Wire) => `- [${e.status === 'completed' ? 'x' : ' '}] ${String(e.content)}`).join('\n'))
        else if (plan.type === 'markdown') messages.set(id, String(plan.content ?? ''))
        else messages.delete(id)
        updateText()
        break
      }
      case 'plan_removed': messages.delete(`plan:${u.planId}`); updateText(); break
      case 'usage_update':
        // `used` is context occupancy, not billable input. Never count it as consumed tokens.
        if (u.cost?.currency === 'USD' && typeof u.cost.amount === 'number') cumulativeCost = finite(u.cost.amount)
        break
      case 'state_update':
        if (u.state === 'idle' && u.stopReason) { idle = u; complete?.(u) }
        break
    }
  }

  const permission = async (request: Wire, signal: AbortSignal): Promise<v1.RequestPermissionResponse> => {
    if (!prompting || stopped || signal.aborted || request.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } }
    const subject = request.subject
    const toolCall = subject?.type === 'tool_call' ? subject.toolCall : request.toolCall ?? { kind: subject?.type === 'command' ? 'execute' : 'other' }
    // IDs alone cannot weaken an earlier tool's kind or changed paths.
    const tracked = tools.get(toolCall.toolCallId) ?? {}
    const tool = { ...tracked, ...toolCall, kind: toolCall.kind ?? tracked.kind }
    const reads = ['read', 'search', 'think']
    if (tracked.kind && !reads.includes(tracked.kind) && reads.includes(tool.kind)) tool.kind = tracked.kind
    const changed = mergeAcpChangedPaths(acpChangedPathsOfToolCall(tracked), acpChangedPathsOfToolCall(toolCall))
    const checkedTool = { ...tool, locations: changed === 'unknown' ? null : changed.map((path) => ({ path })), content: changed === 'unknown' ? [{}] : [], rawInput: undefined }
    const command = subject?.type === 'command' ? subject.command : tool.rawInput?.command
    const blocked = tool.kind === 'execute' && typeof command === 'string' && decide(input.access, command, input.cwd, input.cwd, new Set()).decision === 'deny'
    const disposition = blocked || (input.access === 'plan' && !['read', 'search', 'think'].includes(tool.kind))
      ? 'deny'
      : acpPermissionDisposition({
        runtimeMode: input.access === 'ask' ? 'approval-required' : input.access === 'full' ? 'full-access' : 'auto-accept-edits',
        cwd: input.cwd,
        ...(input.access === 'plan' ? { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } } : {}),
        ...(input.access === 'full' ? { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } } : {}),
      }, { toolCall: checkedTool, subject })
    const allowed = disposition === 'allow' || (disposition === 'ask' && await input.permission?.(String(request.title ?? tool.title ?? 'Use this tool')))
    const option = (request.options ?? []).find((o: Wire) => o.kind === (allowed ? 'allow_once' : 'reject_once'))
    if (!allowed) result.denied.push(String(tool.title ?? tool.kind ?? 'Tool'))
    if (stopped || signal.aborted || !option) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId: option.optionId } }
  }

  const done = (async (): Promise<Result> => {
    try {
      const versions = config.protocol === 'v1' ? [1] : config.protocol === 'v2' ? [2] : [2, 1]
      let hello: Wire | undefined
      let protocol = 1
      for (const ver of versions) {
        if (stopped) throw new Error('Stopped')
        const base = await env()
        const environment = { ...base, ...input.env, ...(input.front ? { PATH: `${input.front}${delimiter}${base.PATH}` } : {}) }
        if (stopped) throw new Error('Stopped')
        child = launch(executable, args, { cwd: input.cwd, env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
        child.stdin!.on('error', () => {})
        child.stderr!.on('data', (b: Buffer) => { if (stderr.length < 16384) stderr += b.toString() })
        // Never advertise file or terminal capabilities in v2: those are agent-owned.
        const app = ver === 2 ? v2.client({ name: 'lunchbox' }) : v1.client({ name: 'lunchbox' })
        const handlers = app as v1.ClientApp
        handlers.onRequest('session/request_permission', ({ params, signal }) => permission(params, signal))
        handlers.onNotification('session/update', ({ params }) => update(params))
        if (ver === 1) {
          const v1app = app as v1.ClientApp
          const pathFor = (path: string) => input.access === 'full' ? resolve(input.cwd, path) : inside(input.cwd, path)
          v1app.onRequest('fs/read_text_file', async ({ params, signal }) => {
            if (stopped || signal.aborted || params.sessionId !== sessionId) throw new Error('Session is not active')
            const content = await readFile(pathFor(params.path), 'utf8')
            const lines = content.split('\n'), start = Math.max(0, (params.line ?? 1) - 1)
            return { content: lines.slice(start, params.limit ? start + params.limit : undefined).join('\n') }
          })
          v1app.onRequest('fs/write_text_file', async ({ params, signal }) => {
            if (stopped || signal.aborted || params.sessionId !== sessionId || input.access === 'plan') throw new Error('File change refused')
            const file = pathFor(params.path)
            if (input.access === 'ask' && !await input.permission?.(`Write ${params.path}`)) throw new Error('File change declined')
            if (stopped || signal.aborted) throw new Error('Stopped')
            // Resolve once more after approval, because a symlink may have changed meanwhile.
            if (pathFor(params.path) !== file) throw new Error('File path changed')
            await mkdir(dirname(file), { recursive: true })
            await writeFile(file, params.content)
            return {}
          })
          const checkSession = (id: string) => { if (!prompting || id !== sessionId || stopped) throw new Error('Session is not active') }
          v1app.onRequest('terminal/create', ({ params }) => { checkSession(params.sessionId); return terminals.create(params) })
          v1app.onRequest('terminal/output', ({ params }) => { checkSession(params.sessionId); return terminals.output(params) })
          v1app.onRequest('terminal/wait_for_exit', ({ params }) => { checkSession(params.sessionId); return terminals.wait(params) })
          v1app.onRequest('terminal/kill', ({ params }) => { checkSession(params.sessionId); return terminals.kill(params) })
          v1app.onRequest('terminal/release', ({ params }) => { checkSession(params.sessionId); return terminals.release(params) })
        }
        const connection = app.connect(v1.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>))
        closeConnection = () => connection.close()
        disconnected = connection.closed
        peer = connection.agent as Peer
        child.on('error', (e) => connection.close(e))
        try {
          const negotiated: Wire = await peer.request('initialize', ver === 2
            ? { protocolVersion: v2.PROTOCOL_VERSION, info: { name: 'lunchbox', version: '0.1.9' }, capabilities: {} }
            : { protocolVersion: v1.PROTOCOL_VERSION, clientInfo: { name: 'lunchbox', version: '0.1.9' }, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } },
            { signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(15000)]) })
          if (negotiated.protocolVersion !== ver) throw new Error(`Agent negotiated ACP ${negotiated.protocolVersion}`)
          hello = negotiated
          protocol = ver
          break
        } catch (e) {
          connection.close(); stop(child); child = undefined
          if (stopped || ver === versions.at(-1)) throw e
          hello = undefined
        }
      }
      if (!peer || !hello) throw new Error('ACP initialization failed')
      const capabilities = hello.capabilities ?? hello.agentCapabilities ?? {}
      const canResume = protocol === 2 ? capabilities.session != null : !!capabilities.loadSession
      const mcp = input.hands && (protocol === 2 ? capabilities.session?.mcp?.http : capabilities.mcpCapabilities?.http)
        ? [{ type: 'http', name: 'lunchbox', url: input.hands, headers: [] }] : []
      let session: Wire
      if (input.session && canResume) {
        sessionId = input.session
        session = await peer.request(protocol === 2 ? 'session/resume' : 'session/load', { sessionId, cwd: input.cwd, mcpServers: mcp }, { signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(15000)]) })
      } else {
        // A stored native session must never silently become a fresh session with only a delta.
        if (input.session) throw new Error('ACP session could not be resumed')
        session = await peer.request('session/new', { cwd: input.cwd, mcpServers: mcp }, { signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(15000)]) })
        sessionId = session.sessionId
      }
      if (!sessionId) throw new Error('ACP agent did not return a session ID')
      if (canResume) result.session = sessionId
      const options: Wire[] = session.configOptions ?? []
      const modelOption = options.find((o) => o.category === 'model' && o.type === 'select')
      const thoughtOption = options.find((o) => (o.category === 'thought_level' || /^(thought_level|reasoning_effort|thinking)$/.test(String(o.id ?? ''))) && o.type === 'select')
      const choices: Wire[] = (modelOption?.options ?? []).flatMap((o: Wire) => o.options ?? [o])
      const rawEntries: AcpModelEntry[] = (session.models?.availableModels ?? choices)
        .map((m: Wire) => ({ id: m.modelId ?? m.value, name: typeof m.name === 'string' ? m.name : undefined }))
        .filter((m: AcpModelEntry): m is AcpModelEntry => typeof m.id === 'string' && !!m.id)
      const currentModel = typeof session.models?.currentModelId === 'string'
        ? session.models.currentModelId
        : typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined
      const thoughtChoices: Wire[] = (thoughtOption?.options ?? []).flatMap((o: Wire) => o.options ?? [o])
      const thoughtLevels = thoughtChoices.map((o: Wire) => o.value).filter((v: unknown): v is string => typeof v === 'string' && !!v)
      const catalog = groupAcpModels(rawEntries, currentModel, typeof thoughtOption?.id === 'string' ? thoughtOption.id : undefined, thoughtLevels)
      catalogs.set(config.id, catalog)
      if (probe) { result.text = `ACP v${protocol} connected`; return result }
      const selected = resolveAcpSelection(catalog, input.model, input.effort)
      if (selected.modelId) {
        if (modelOption) await peer.request('session/set_config_option', { sessionId, configId: modelOption.id, value: selected.modelId }, { signal: ctl.signal })
        else if (protocol === 1 && session.models) await peer.request('session/set_model', { sessionId, modelId: selected.modelId }, { signal: ctl.signal })
        else if (input.model) throw new Error('This ACP agent does not advertise model selection. Clear the model to use its default.')
        result.model = selected.modelId
      }
      if (selected.thoughtValue && catalog.thoughtConfigId) {
        await peer.request('session/set_config_option', { sessionId, configId: catalog.thoughtConfigId, value: selected.thoughtValue }, { signal: ctl.signal })
      }
      // Prefer a read-only mode when advertised; the client's permission policy remains authoritative.
      if (protocol === 1 && input.access === 'plan' && session.modes?.availableModes?.some((m: Wire) => m.id === 'plan')) {
        await peer.request('session/set_mode', { sessionId, modeId: 'plan' }, { signal: ctl.signal })
      }
      prompting = true
      if (input.limits?.minutes) cap = setTimeout(() => { result.error = 'The turn reached the time limit in Settings'; ctl.abort(); if (child) stop(child) }, input.limits.minutes * 60000)
      const prompt = input.fresh === false ? input.prompt : `${input.system}\n\n${input.prompt}`
      const response = await peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, { signal: ctl.signal })
      if (protocol === 2) {
        // Closed may already have fired when a fast process acknowledged and exited.
        const state = idle ?? await Promise.race([
          new Promise<Wire>((ok) => { complete = ok }),
          disconnected!.then(() => { throw new Error('ACP connection closed before the turn finished') }),
        ])
        if (state.stopReason === 'error') throw new Error(state.error?.message ?? 'ACP provider failed')
        if (state.stopReason === 'cancelled') result.error = 'Stopped'
        else if (state.stopReason !== 'end_turn') result.error = `ACP stopped: ${state.stopReason}`
      } else if (response.stopReason !== 'end_turn') result.error = `ACP stopped: ${response.stopReason}`
      // Some v1 agents expose prompt usage as an extension; v2 reports cumulative session cost.
      const usage = response.usage
      if (usage) {
        result.usage.input = finite(usage.inputTokens)
        result.usage.output = finite(usage.outputTokens)
        result.usage.cached = finite(usage.cachedReadTokens)
      }
    } catch (e) {
      result.error ??= stopped ? 'Stopped' : (e as Error).message
      const limit = limitOf(`${result.error}\n${stderr}`)
      if (!stopped && limit) result.limit = limit
    } finally {
      // Failed turns still consumed what the agent reported before the failure.
      if (cumulativeCost !== undefined) {
        result.usage.cost = Math.max(0, cumulativeCost - (input.meter?.cost ?? 0))
        result.meter = { cost: cumulativeCost, rows: {} }
      }
      clearTimeout(cap)
      prompting = false
      terminals.dispose()
      closeConnection?.()
      if (child) stop(child)
      result.ms = Date.now() - t0
    }
    return result
  })()
  return { done, stop() { stopped = true; if (peer && sessionId) void peer.notify('session/cancel', { sessionId }).catch(() => {}); ctl.abort(); closeConnection?.(); if (child) stop(child) } }
}
