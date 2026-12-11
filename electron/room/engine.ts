import { createHash, randomUUID } from 'node:crypto'
import { addressed } from '../../shared/address'
import { sentence } from '../../shared/steps'
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import type { Access, Act, AgentInfo, Block, DecideAction, Event, Flow, Hit, Live, LiveRun, LiveTurn, Pack, RoomMeta, RoomTask, RoomSummary, Skill, Usage, Waiting } from '../../shared/types'
import { asks, plan } from '../../shared/plan'
import { classify } from '../../shared/route'
import { clean, tidy } from '../../shared/clean'
import { DESIGN_SOURCES, DIRECTION, directionGist, spark, studioChecks } from '../../shared/studio'
import { describe as schedule } from '../../shared/flow'
import { def, detect, run, type Result } from '../agents'
import { plain } from '../agents/parse'
import type { Guard, Hands, Tool, Watch } from '../hands'
import { rates } from '../../shared/prices'
import { openaiImage, target } from '../images'
import { kit, type Host } from './kit'
import { clearMemory, writeMemory } from './project'
import { ask, execute, kill, type Answer, type Ran } from '../shell'
import { decide, prefix } from '../policy'
import type { Verdict } from '../../shared/types'
import type { Bench } from '../agents/bench'
import type { Snapshots } from '../snap'
import type { Store } from '../store'
import { briefing, line, prompt, protocol } from './context'
import { check, suggest } from './proof'
import { binsOf, instead, reach, refusals, REFUSED, shims, type Reach } from './reach'

type Hooks = {
  emit(channel: string, payload: unknown): void
  turned?(agent: string, usage: Usage): void
  notify(title: string, body: string, room: string): void
  packs(): Pack[]
  // Tools from outside the room: the built-in browser and any MCP servers the person connected.
  tools?(who: string, workspace: string, access: Access, room: string): Tool[]
  // Creates a flow the person accepted from a card in a room. Set once the app's flows exist.
  flow?(f: Pick<Flow, 'name' | 'steps' | 'crew' | 'workspace' | 'access' | 'every' | 'at' | 'day' | 'pack'>): Flow | undefined
}

// cut carries what an agent wrote before a usage limit stopped it, for whoever takes the task over.
type Task = RoomTask

// tried holds who already failed on this message, so a failure everyone shares is not handed round in circles.
// main is who follows the conversation for this message: the room's main agent, or its stand-in.
// Everyone else who takes part gets a briefing instead of the log.
// host: the turn that called for help, so what the helpers write is shown inside it.
type Ctx = { gen: number; hops: { n: number }; arena?: string; allow?: string[]; depth?: number; models?: Record<string, string>; tried?: Set<string>; main?: string; host?: { turn: string; mark: () => number } }
const within = (ctx: Ctx) => (ctx.host ? { inside: { turn: ctx.host.turn, mark: ctx.host.mark() } } : {})
type Said = { who: string; text: string; asks: { to: string; ask: string }[] }

// Handoffs per message and failures of one command in one turn are only limited when the person
// sets a limit in Settings; otherwise agents work until they are done or stopped.
const FLOW_ASK = 15 * 60e3
// Grok Build only loads MCP servers from config files, which the room does not touch.
const BORROWS = new Set(['claude', 'codex', 'gemini'])
const LOST_SESSION = /(session|conversation|thread|rollout)[^\n]{0,60}(not found|no such|invalid|expired|unknown|missing|does not exist|could not be (found|loaded|resumed))|no (conversation|session|thread|rollout) found|(could not|cannot|can't|failed to|unable to) (find|load|resume)[^\n]{0,40}(session|conversation|thread|rollout)|--resume|unexpected[^\n]{0,30}(session|resume)/i
// The site an address for the browser leads to, or nothing for this computer. Words with no
// address in them are a web search.
export function siteOf(url: string) {
  const u = url.trim()
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(u)) return ''
  if (!/^https?:\/\//i.test(u) && (/\s/.test(u) || !u.includes('.'))) return 'a web search'
  try {
    const host = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase()
    return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/.test(host) || host.endsWith('.localhost') ? '' : host
  } catch { return 'a web search' }
}

// What "always" remembers for edits in Ask mode, in the place command prefixes are kept.
const EDITS = '\u0000edits'
const uid = () => randomUUID().replace(/-/g, '').slice(0, 14)

// Whole command outputs, kept beside the shortened ones the agents were shown.
const OUTPUTS = join(tmpdir(), 'lunchbox-output')
const outputs = (room: string) => join(OUTPUTS, room)

// Keeping a session's cache from running out. A ping reads the whole session at the cached
// price, which is a fraction of writing it again, so a few are worth it against the chance the
// person comes back: at most this share of what a cold start would cost goes on pings.
const PING = 'Lunchbox sent this to keep the session cached. The person did not write it. Reply with the single word: ok'
const PING_SHARE = 0.2
// A session smaller than this costs too little to pick up cold for a ping to matter.
const WARM_MIN = 30000
const SOON = (ttl: number) => (ttl >= 3600 ? 300e3 : 45e3)
type Warmth = {
  session: string; model?: string; access: Access; tools: Tool[]
  // When the last real turn ended, how long its cache lives, and how big the session was.
  at: number; ttl: number; size: number
  // The session caches for five minutes by the room's choice, so a ping has to ask for the same.
  short: boolean
  pinged?: number; pings: number; timer?: NodeJS.Timeout
}
type Draft<E = Event> = E extends Event ? Omit<E, 'id' | 'at'> : never

// The design files a project carries, each listed once even on a disk that ignores case.
function designFiles(workspace: string) {
  const seen = new Set<string>()
  return DESIGN_SOURCES.filter((f) => existsSync(join(workspace, f)) && !seen.has(f.toLowerCase()) && !!seen.add(f.toLowerCase()))
}

export class Engine {
  agents: AgentInfo[] = []
  private lives = new Map<string, Live>()
  private procs = new Map<string, Set<{ stop(): void; done: Promise<unknown> }>>()
  private queues = new Map<string, Promise<unknown>>()
  // Jobs waiting or running per room. A message sent while this is above zero is queued.
  private pending = new Map<string, number>()
  private gens = new Map<string, number>()
  private flushed = new Set<string>()
  private allowed = new Map<string, Set<string>>()
  private liveTimers = new Map<string, NodeJS.Timeout>()
  private listTimer: NodeJS.Timeout | null = null
  private projectTimers = new Map<string, NodeJS.Timeout>()
  private warmth = new Map<string, Warmth>()
  // A folder of stand-ins for the agents' commands, first on the PATH of every agent a room starts.
  private front = ''
  private shimmed = ''
  private resumeTimer?: NodeJS.Timeout

  constructor(private store: Store, private hooks: Hooks, private hands?: Hands, private snaps?: Snapshots) {}

  async refresh() {
    this.agents = await detect(this.store.keys(), this.store.settings.models, this.store.health)
    const bins = [...binsOf(this.agents).keys()]
    if (bins.join() !== this.shimmed) { this.shimmed = bins.join(); this.front = shims(join(this.store.dir, 'shims'), bins) }
    this.hooks.emit('agents', this.agents)
    this.scheduleResume()
    return this.agents
  }

  private agent = (id: string) => this.agents.find((a) => a.id === id)
  private name = (id: string) => this.agent(id)?.short ?? id

  why(id: string): string | null {
    const a = this.agent(id)
    if (!a) return 'is not set up'
    if (this.store.settings.disabled.includes(id)) return 'is turned off'
    if (!a.ready) return a.note ?? 'is not ready'
    const spent = this.store.spent[id]
    if (spent && spent.until > Date.now()) return 'is out until it resets'
    const budget = this.store.settings.budgets[id]
    if (budget > 0 && (this.store.totals().today[id]?.cost ?? 0) >= budget) return 'is over today\'s budget'
    return null
  }

  // The next crewmate who can take the work, in crew order, preferring one with the same hands.
  // The next one in the crew who can take the work. When the whole crew is out, anyone else that
  // is set up and ready takes it, so a wall never ends the task. The asker never answers itself.
  private fallback(meta: RoomMeta, from: string, asker?: string, tried?: Set<string>) {
    const needTools = this.agent(from)?.tools
    const order = [...meta.crew.slice(meta.crew.indexOf(from) + 1), ...meta.crew.slice(0, Math.max(0, meta.crew.indexOf(from)))]
    const outside = this.agents.filter((a) => !meta.crew.includes(a.id) && a.ready).map((a) => a.id)
    const ok = [...order, ...outside].filter((id) => id !== from && id !== asker && !tried?.has(id) && !this.why(id))
    return ok.find((id) => !needTools || this.agent(id)?.tools) ?? ok[0] ?? null
  }

  live(room: string): Live {
    let l = this.lives.get(room)
    if (!l) this.lives.set(room, (l = { turns: [], runs: [], doing: '', active: null, waiting: false, queued: [] }))
    return l
  }

  private changed(room: string) {
    if (this.liveTimers.has(room)) return
    this.liveTimers.set(room, setTimeout(() => {
      this.liveTimers.delete(room)
      const live = this.live(room)
      live.waiting = this.waiting(room)
      this.hooks.emit('room:live', { room, live })
    }, 40))
    this.list()
  }

  private list() {
    this.listTimer ??= setTimeout(() => {
      this.listTimer = null
      this.hooks.emit('rooms', this.summaries())
    }, 120)
  }

  // Whether a room has a decision nobody answered, per room. The room list asks this of every room,
  // so the answer is kept and worked out again only when a decision is asked or answered; reading
  // each log every time would also keep every room in memory.
  private undecided = new Map<string, boolean>()

  private waiting(room: string) {
    if (this.live(room).runs.some((r) => r.state === 'asking')) return true
    let open = this.undecided.get(room)
    if (open === undefined) {
      const events = this.store.peek(room)
      const chosen = new Set(events.filter((e) => e.kind === 'chose').map((e) => (e as { ref: string }).ref))
      open = events.some((e) => e.kind === 'decide' && !chosen.has(e.id))
      this.undecided.set(room, open)
    }
    return open
  }

  // The person's limits on handoffs per message; with none set, the crew hands on until it is done.
  // A limit also bounds how many rounds of @handle questions one message may have.
  private maxHops() { return this.store.settings.limits?.handoffs || Infinity }
  private maxRounds() { const h = this.store.settings.limits?.handoffs; return h ? Math.max(1, Math.ceil(h / 8)) : Infinity }

  summaries(): RoomSummary[] {
    return this.store.list().map((m) => {
      const l = this.live(m.id)
      return { id: m.id, name: m.name, created: m.created, updated: m.updated, crew: m.crew, workspace: m.workspace, pack: m.pack, flow: m.flow, pinned: m.pinned, archived: m.archived, busy: l.turns.length + l.runs.length > 0, waiting: this.waiting(m.id) }
    })
  }

  private add(room: string, draft: Draft): Event {
    const event = { ...draft, id: uid(), at: Date.now() } as Event
    this.store.append(room, event)
    if (event.kind === 'decide' || event.kind === 'chose') this.undecided.delete(room)
    this.hooks.emit('room:event', { room, event })
    this.list()
    return event
  }

  private block(room: string, id: string, title: string, text: string, by?: string) {
    this.store.update(room, (m) => {
      const b = m.blocks.find((x) => x.id === id)
      if (b) {
        if (b.text === text && b.title === title) return
        Object.assign(b, { title, text, v: b.v + 1, at: Date.now(), by })
      } else m.blocks.push({ id, title, text, v: 1, at: Date.now(), by } satisfies Block)
    })
    this.hooks.emit('room:meta', this.store.room(room))
    this.syncProject(room)
  }

  // The room's memory, mirrored into AGENTS.md (and CLAUDE.md / GEMINI.md when the project has
  // them) so the same agents opened outside Lunchbox know what the room decided.
  private syncProject(room: string) {
    if (!this.store.room(room)?.project) return
    clearTimeout(this.projectTimers.get(room))
    this.projectTimers.set(room, setTimeout(() => {
      this.projectTimers.delete(room)
      const meta = this.store.room(room)
      if (meta?.project) try { writeMemory(meta) } catch (e) { this.add(room, { kind: 'note', text: `Could not update AGENTS.md: ${(e as Error).message}`, tone: 'warn' }) }
    }, 600))
  }

  setProject(room: string, on: boolean) {
    const meta = this.store.room(room)
    if (!meta || !!meta.project === on) return []
    this.store.update(room, (m) => { m.project = on || undefined })
    this.hooks.emit('room:meta', this.store.room(room))
    if (!on) { clearMemory(meta.workspace); return [] }
    return writeMemory(meta)
  }

  private async checkpoint(room: string, event: string, access: Access) {
    const meta = this.store.room(room)
    if (!meta || !this.snaps || access === 'plan' || this.store.settings.snapshots === false) return
    const live = this.live(room)
    live.doing = 'Saving a checkpoint of the folder'
    this.changed(room)
    const text = this.store.events(room).find((e) => e.id === event)
    const snap = await this.snaps.take(meta.workspace, `Before: ${text?.kind === 'you' ? text.text.slice(0, 120) : event}`)
    if (!snap) return
    this.store.update(room, (m) => { m.checkpoints = [...(m.checkpoints ?? []), { ref: snap.ref, event, at: Date.now() }].slice(-60) })
    this.hooks.emit('room:meta', this.store.room(room))
  }

  async changedSince(room: string, event: string) {
    const meta = this.store.room(room)
    const cp = meta?.checkpoints?.find((c) => c.event === event)
    if (!meta || !cp || !this.snaps) return []
    return this.snaps.changed(meta.workspace, cp.ref)
  }

  // What the crew changed in answer to one message: from its checkpoint to the next message's,
  // or to the folder as it is now when it is the latest.
  async changesFor(room: string, event: string) {
    const meta = this.store.room(room)
    const list = meta?.checkpoints ?? []
    const i = list.findIndex((c) => c.event === event)
    if (!meta || i < 0 || !this.snaps) return []
    return this.snaps.diff(meta.workspace, list[i].ref, list[i + 1]?.ref)
  }

  async rewind(room: string, target: { event?: string; ref?: string }) {
    const meta = this.store.room(room)
    if (!meta || !this.snaps) throw new Error('Checkpoints are not available')
    const ref = target.ref ?? meta.checkpoints?.find((c) => c.event === target.event)?.ref
    if (!ref) throw new Error('There is no checkpoint for that message')
    const busy = [...(this.procs.get(room) ?? [])].map((p) => p.done)
    this.stop(room)
    // A killed agent or command can still write for a moment, and restoring under it would leave a
    // mix of old and new files. Give them a while to exit, but never hang the rewind on one.
    let timer: NodeJS.Timeout | undefined
    await Promise.race([Promise.allSettled([...busy, this.idle(room)]), new Promise((ok) => { timer = setTimeout(ok, 10000) })])
    clearTimeout(timer)
    const r = await this.snaps.restore(meta.workspace, ref)
    const said = this.store.events(room).find((e) => e.id === target.event)
    const what = said?.kind === 'you' ? `before “${title(said.text)}”` : 'where it was before the rewind'
    this.add(room, { kind: 'note', text: `Put the folder back ${what}.${r.removed ? ` ${r.removed} new file${r.removed > 1 ? 's were' : ' was'} removed.` : ''}`, undo: r.undo })
    return r
  }

  private enqueue(room: string, job: (gen: number) => Promise<unknown>) {
    const gen = this.gens.get(room) ?? 0
    this.pending.set(room, (this.pending.get(room) ?? 0) + 1)
    const done = () => this.pending.set(room, (this.pending.get(room) ?? 1) - 1)
    const next = (this.queues.get(room) ?? Promise.resolve()).then(() => ((this.gens.get(room) ?? 0) === gen ? job(gen) : null)).finally(done).catch((e) => {
      this.add(room, { kind: 'note', text: `Something broke: ${e instanceof Error ? e.message : String(e)}`, tone: 'bad' })
      // The job never reached settle, so the room would keep saying someone is working.
      const live = this.live(room)
      if (!live.turns.length) {
        live.active = null
        live.doing = ''
        this.changed(room)
      }
    })
    this.queues.set(room, next)
    return next
  }

  idle(room: string) {
    return this.queues.get(room) ?? Promise.resolve()
  }

  create(opts: { crew: string[]; workspace: string; pack?: string; name?: string; flow?: string; studio?: boolean }): RoomMeta {
    const meta: RoomMeta = {
      id: uid(), name: opts.name || 'New room', created: Date.now(), updated: Date.now(), crew: opts.crew, workspace: opts.workspace, pack: opts.pack, flow: opts.flow, studio: opts.studio || undefined, design: opts.studio ? designFiles(opts.workspace) : undefined,
      sessions: {}, seen: {}, heard: {}, blocks: [], saved: { full: 0, sent: 0 },
    }
    if (opts.studio) Object.assign(meta, this.inspire(meta.id))
    this.store.create(meta)
    this.list()
    return meta
  }

  // A chat held in an agent's own app, brought in as a room. An agent handed its old session picks
  // it up there, so it is marked as having heard everything already in the room.
  adopt(opts: { name: string; crew: string[]; workspace: string; events: Event[]; about: string; session?: { who: string; id: string } }): RoomMeta {
    const s = opts.session
    const meta: RoomMeta = {
      id: uid(), name: opts.name, created: Date.now(), updated: Date.now(), crew: opts.crew, workspace: opts.workspace,
      sessions: s ? { [s.who]: s.id } : {}, seen: s ? { [s.who]: { imported: 1 } } : {}, heard: s ? { [s.who]: opts.events.length } : {},
      blocks: [{ id: 'imported', title: 'Imported chat', text: opts.about, v: 1, at: Date.now() }], saved: { full: 0, sent: 0 },
    }
    this.store.create(meta, opts.events)
    this.list()
    return meta
  }

  // Expert's starting points for a room: three drawn at random, and the gist of the directions the
  // last few Expert rooms wrote, so a new room looks somewhere else.
  private inspire(room: string) {
    const lately: string[] = []
    for (const m of this.store.list()) {
      if (lately.length >= 3) break
      if (m.id === room || !m.studio) continue
      try {
        const gist = directionGist(readFileSync(join(m.workspace, DIRECTION), 'utf8'))
        if (gist && !lately.includes(gist)) lately.push(gist)
      } catch { /* that room never wrote a direction */ }
    }
    return { sparks: spark(), lately }
  }

  // Switching Studio on reads the project's own design files once and keeps the list with the room.
  setStudio(room: string, on: boolean) {
    this.store.update(room, (m) => {
      m.studio = on || undefined
      m.design = on ? designFiles(m.workspace) : undefined
      if (on && !m.sparks) Object.assign(m, this.inspire(room))
    })
    this.hooks.emit('room:meta', this.store.room(room))
  }

  mark(room: string, patch: { pinned?: boolean; archived?: boolean }) {
    if (patch.archived) this.cancelResume(room)
    this.store.update(room, (m) => {
      if (patch.pinned !== undefined) m.pinned = patch.pinned || undefined
      // An archived room leaves the list; pinning it again would only hide it twice.
      if (patch.archived !== undefined) { m.archived = patch.archived || undefined; if (patch.archived) m.pinned = undefined }
    })
    this.list()
  }

  // Every decision and command waiting for a person, across all rooms, newest room first.
  inbox(): Waiting[] {
    return this.store.list().flatMap((m) => {
      // Only rooms with something open are read, through the cache that does not pin them.
      if (!this.waiting(m.id)) return []
      const events = this.store.peek(m.id)
      const chosen = new Set(events.filter((e) => e.kind === 'chose').map((e) => (e as { ref: string }).ref))
      const items: Waiting['items'] = [
        ...events.flatMap((e) => (e.kind === 'decide' && !chosen.has(e.id) ? [{ kind: 'decide' as const, ref: e.id, text: e.text, options: e.options.map((o) => o.label) }] : [])),
        ...this.live(m.id).runs.filter((r) => r.state === 'asking').map((r) => ({ kind: 'run' as const, id: r.id, command: r.command, reason: r.verdict?.reason ?? '' })),
      ]
      return items.length ? [{ room: m.id, name: m.name, items }] : []
    })
  }

  rename(room: string, name: string) {
    this.store.update(room, (m) => { m.name = name.trim() || m.name })
    this.list()
  }

  remove(room: string) {
    this.stop(room)
    this.cool(room)
    try { rmSync(outputs(room), { recursive: true, force: true }) } catch {}
    const folder = this.store.room(room)?.workspace
    this.store.remove(room)
    // Checkpoints hold copies of the folder's files; they go with the last room that used it.
    if (folder && !this.store.list().some((m) => m.workspace === folder)) this.snaps?.drop(folder)
    this.undecided.delete(room)
    this.lives.delete(room)
    this.list()
  }

  setCrew(room: string, crew: string[]) {
    const meta = this.store.room(room)
    if (!meta || !crew.length || crew.join() === meta.crew.join()) return
    this.store.update(room, (m) => { m.crew = crew })
    this.add(room, { kind: 'crew', crew })
    this.hooks.emit('room:meta', this.store.room(room))
  }

  setWorkspace(room: string, workspace: string) {
    // With Expert on, the new folder's own design files lead from now on.
    this.cool(room)
    this.store.update(room, (m) => { m.workspace = workspace; m.sessions = {}; if (m.studio) m.design = designFiles(workspace) })
    this.hooks.emit('room:meta', this.store.room(room))
    this.list()
  }

  fork(room: string, at: string) {
    const meta = this.store.room(room)
    if (!meta) return null
    const events = this.store.events(room)
    const cut = events.findIndex((e) => e.id === at)
    const copy: RoomMeta = {
      ...structuredClone(meta), id: uid(), name: `${meta.name}, fork`, created: Date.now(), updated: Date.now(),
      sessions: {}, seen: {}, heard: {}, forkedFrom: { room, event: at }, project: undefined, flow: undefined,
    }
    this.store.create(copy, events.slice(0, cut < 0 ? events.length : cut + 1))
    this.list()
    return copy
  }

  // Quitting the app stops every agent and command, so nothing keeps editing files afterwards.
  stopAll() {
    for (const room of this.lives.keys()) this.stop(room, undefined, true)
    clearTimeout(this.resumeTimer)
    for (const w of this.warmth.values()) clearTimeout(w.timer)
    this.warmth.clear()
  }

  // Outputs from rooms nobody has worked in for a few days are of no use to anyone.
  sweep() {
    try {
      for (const name of readdirSync(OUTPUTS)) {
        const dir = join(OUTPUTS, name)
        if (Date.now() - statSync(dir).mtimeMs > 3 * 86400e3) rmSync(dir, { recursive: true, force: true })
      }
    } catch {}
  }

  private cool(room: string, who?: string) {
    for (const [key, w] of this.warmth) {
      if (key !== `${room}:${who}` && !(who === undefined && key.startsWith(`${room}:`))) continue
      clearTimeout(w.timer)
      this.warmth.delete(key)
      const live = this.lives.get(room)
      const agent = key.slice(room.length + 1)
      if (live?.warm?.[agent]) { delete live.warm[agent]; this.changed(room) }
    }
  }

  // After a turn, the room waits until the session's cache is about to run out and reads it once
  // more, in a copy of the session that is thrown away, so the next message finds it cached.
  private keepWarm(room: string, who: string, w: Omit<Warmth, 'pings' | 'timer'>) {
    this.cool(room, who)
    if (w.size < WARM_MIN) return
    const state: Warmth = { ...w, pings: 0 }
    this.warmth.set(`${room}:${who}`, state)
    this.wait(room, who, state)
  }

  private wait(room: string, who: string, w: Warmth) {
    const p = rates(who, w.model ?? '', w.ttl)
    const most = Math.max(1, Math.min(w.ttl >= 3600 ? 2 : 6, p ? Math.floor(PING_SHARE / (p.read / p.write)) : 2))
    if (w.pings >= most) return
    const due = (w.pinged ?? w.at) + w.ttl * 1000 - SOON(w.ttl)
    w.timer = setTimeout(() => { this.ping(room, who, w).catch(() => {}) }, Math.max(0, due - Date.now()))
    w.timer.unref()
  }

  private async ping(room: string, who: string, w: Warmth) {
    const meta = this.store.room(room)
    const lapses = (w.pinged ?? w.at) + w.ttl * 1000
    // A timer that fires late, after the computer slept, finds the cache gone: a ping would then
    // pay to write it all again for nobody.
    const gone = !meta || meta.archived || meta.sessions[who] !== w.session || this.store.settings.saving?.warm === false || Date.now() > lapses - 5000
    if (gone || this.why(who)) return this.cool(room, who)
    const saving = this.store.settings.saving ?? {}
    const grant = this.hands?.grant(w.tools, { kind: 'refuse' })
    const running = run(who, {
      prompt: PING, system: '', fresh: false, cwd: meta.workspace, access: w.access, model: w.model, session: w.session, fork: true,
      hands: grant?.url || undefined, hook: grant?.hook || undefined, guarded: true, outputs: saving.trim !== false ? outputs(room) : undefined,
      effort: this.store.settings.effort?.[who], lean: saving.lean, short: w.short,
    }, this.store.keys(), () => {})
    const procs = this.procs.get(room) ?? new Set()
    this.procs.set(room, procs)
    procs.add(running)
    let r: Result
    try { r = await running.done } finally { grant?.revoke(); procs.delete(running) }
    if (r.usage.cost > 0 || r.usage.cached > 0) {
      // A ping counts toward cost and nothing else, so the tokens it read never show up as saved.
      this.store.record(who, room, { input: 0, output: 0, cached: 0, cost: r.usage.cost, pings: r.usage.cost, v: 2 })
      this.hooks.emit('ledger', this.ledger())
      this.hooks.turned?.(who, r.usage)
    }
    // The agent's own turn began meanwhile, and that turn sets a timer of its own when it ends.
    if (this.warmth.get(`${room}:${who}`) !== w) return
    // It only kept the cache alive if it found it alive.
    if (r.error || !r.first || r.first.written > r.first.read) return this.cool(room, who)
    w.pinged = Date.now()
    w.pings++
    const live = this.live(room)
    live.warm = { ...live.warm, [who]: w.pinged }
    this.changed(room)
    this.wait(room, who, w)
  }

  // Stopping is instant from the user's side: what each agent wrote so far lands in the room now
  // and the live turns clear, while the processes are killed and exit in their own time.
  stop(room: string, why?: string, preserveResume = false) {
    if (!preserveResume) this.cancelResume(room)
    this.gens.set(room, (this.gens.get(room) ?? 0) + 1)
    for (const p of this.procs.get(room) ?? []) p.stop()
    this.procs.get(room)?.clear()
    const live = this.live(room)
    // Commands too: a running one is killed and one waiting for approval is refused, so the
    // room's queue never hangs on a question nobody will answer.
    for (const r of live.runs) kill(r.id)
    for (const id of this.quiet.get(room) ?? []) kill(id)
    for (const lt of live.turns) {
      this.flushed.add(lt.id)
      if (lt.text.trim()) this.add(room, { kind: 'say', who: lt.who, text: clean(lt.text).trim(), acts: lt.acts, error: 'Stopped' })
    }
    live.turns = []
    live.doing = ''
    live.active = null
    const queued = live.queued ?? []
    live.queued = []
    if (why) this.add(room, { kind: 'note', text: why, tone: 'warn' })
    this.giveBack(room, queued)
    this.hooks.emit('room:live', { room, live })
    this.list()
  }

  pin(room: string, eventId: string) {
    const e = this.store.events(room).find((x) => x.id === eventId)
    if (!e) return
    const text = e.kind === 'say' ? e.text : e.kind === 'hands' ? e.answer : e.kind === 'you' ? e.text : e.kind === 'run' ? `${e.command}\n${e.out}` : ''
    const by = e.kind === 'say' ? e.who : e.kind === 'hands' ? e.to : 'you'
    if (text) this.block(room, `pin-${e.id}`, `Pinned from ${by === 'you' ? 'you' : this.name(by)}`, text, by)
  }

  editBlock(room: string, id: string, text: string) {
    const b = this.store.room(room)?.blocks.find((x) => x.id === id)
    if (b) this.block(room, id, b.title, text, 'you')
  }

  dropBlock(room: string, id: string) {
    this.store.update(room, (m) => { m.blocks = m.blocks.filter((b) => b.id !== id) })
    this.hooks.emit('room:meta', this.store.room(room))
  }

  send(room: string, text: string, access: Access, opts: boolean | { arena?: boolean; files?: string[]; from?: 'flow' | 'phone' } = {}) {
    const { arena = false, files, from } = typeof opts === 'boolean' ? { arena: opts } : opts
    const meta = this.store.room(room)
    if (!meta || (!text.trim() && !files?.length)) return
    this.cancelResume(room)
    if (text.startsWith('!')) {
      const command = text.slice(1).trim()
      if (command) this.enqueue(room, () => this.shell(room, 'you', command, access))
      return
    }
    // An agent is reached by @ or by name, any that is set up. One from outside the crew joins it.
    const mentioned = addressed(text, this.agents.filter((a) => a.ready))
    const joining = mentioned.filter((id) => !meta.crew.includes(id))
    if (joining.length) this.setCrew(room, [...meta.crew, ...joining])
    const cat = classify(text)
    // The main agent, first in the crew, takes every message the person does not address to someone.
    const main = this.main(meta)
    const lead = mentioned[0] ?? main
    const record = () => {
      const first = !this.store.events(room).some((e) => e.kind === 'you')
      const said = this.add(room, { kind: 'you', text, to: mentioned.length ? mentioned : undefined, arena: arena || undefined, cat, lead: arena ? undefined : lead, files: files?.length ? files : undefined, from })
      if (first) {
        this.block(room, 'brief', 'Brief', text, 'you')
        if (meta.name === 'New room') this.rename(room, title(text))
      }
      return said
    }
    // While an agent is still answering, the message waits under the live turn and joins the
    // room when its turn comes, so the transcript keeps the order things were answered in.
    if ((this.pending.get(room) ?? 0) > 0) {
      const q = { id: uid(), text, files: files?.length ? files : undefined }
      const live = this.live(room)
      live.queued = [...(live.queued ?? []), q]
      this.hooks.emit('room:live', { room, live })
      return this.enqueue(room, async (gen) => {
        if (!this.unqueue(room, q.id)) return
        await this.answer(room, record(), { access, arena, mentioned, main, lead, gen })
      })
    }
    const said = record()
    return this.enqueue(room, (gen) => this.answer(room, said, { access, arena, mentioned, main, lead, gen }))
  }

  private async answer(room: string, said: Event, o: { access: Access; arena: boolean; mentioned: string[]; main: string; lead: string; gen: number }) {
    this.cancelResume(room)
    const { access, arena, mentioned, main, lead, gen } = o
    const meta = this.store.room(room)
    if (!meta) return
    await this.checkpoint(room, said.id, access)
    const ctx: Ctx = { gen, hops: { n: 0 }, main }
    if (arena) {
      const id = uid()
      const crew = meta.crew.filter((c) => !this.why(c))
      if (!crew.length) this.add(room, { kind: 'note', tone: 'warn', text: 'Nobody in the crew can answer right now. Each agent is out, turned off or over its budget; see Pool for when they are back.' })
      await Promise.all(crew.map((who) => this.turn(room, who, { kind: 'reply' }, access, { ...ctx, arena: id })))
    } else {
      await this.conversation(room, lead, { kind: 'reply' }, access, ctx)
      // Everyone else named at the start answers in turn, each seeing what came before.
      for (const who of mentioned.slice(1)) {
        if ((this.gens.get(room) ?? 0) !== gen) break
        await this.conversation(room, who, { kind: 'reply' }, access, ctx)
      }
    }
    this.settle(room)
  }

  private unqueue(room: string, id: string) {
    const live = this.live(room)
    const q = live.queued?.find((x) => x.id === id)
    if (!q) return null
    live.queued = live.queued.filter((x) => x.id !== id)
    this.hooks.emit('room:live', { room, live })
    return q
  }

  // A queued message the person wants back goes into the message box to be edited and sent again.
  takeBack(room: string, id: string) {
    const q = this.unqueue(room, id)
    if (q) this.giveBack(room, [q])
  }

  private giveBack(room: string, list: { text: string; files?: string[] }[]) {
    if (!list.length) return
    const live = this.live(room)
    live.back = { text: list.map((q) => q.text).join('\n\n'), files: list.flatMap((q) => q.files ?? []), n: Date.now(), merge: true }
    this.hooks.emit('room:live', { room, live })
  }

  // The first crewmate that is still set up; a removed connector does not keep the role.
  private main(meta: RoomMeta): string
  private main(meta: RoomMeta | undefined): string | undefined
  private main(meta: RoomMeta | undefined) {
    return meta && (meta.crew.find((id) => this.agent(id)) ?? meta.crew[0])
  }

  pick(room: string, arena: string, who: string) {
    const events = this.store.events(room)
    if (events.some((e) => e.kind === 'pick' && e.arena === arena)) return
    const answers = events.filter((e) => e.kind === 'say' && e.arena === arena)
    const first = events.indexOf(answers[0])
    const asked = events.slice(0, first).findLast((e) => e.kind === 'you')
    const cat = (asked?.kind === 'you' && asked.cat) || classify(asked?.kind === 'you' ? asked.text : '')
    this.add(room, { kind: 'pick', arena, who })
    this.store.win(who, cat, answers.map((e) => (e as { who: string }).who))
    this.decision(room, `Picked ${this.name(who)}'s answer in a side by side`)
    this.hooks.emit('ledger', this.ledger())
  }

  private decision(room: string, line: string) {
    const prev = this.store.room(room)?.blocks.find((b) => b.id === 'decisions')?.text
    this.block(room, 'decisions', 'Decisions', [prev, `- ${line}`].filter(Boolean).join('\n'), 'you')
  }

  decide(room: string, ref: string, index: number, access: Access) {
    const events = this.store.events(room)
    const e = events.find((x) => x.id === ref)
    if (!e || e.kind !== 'decide' || events.some((x) => x.kind === 'chose' && x.ref === ref)) return
    const opt = e.options[index]
    if (!opt) return
    this.add(room, { kind: 'chose', ref, label: opt.label })
    this.decision(room, `${e.text} Chose: ${opt.label}`)
    const a = opt.action
    if (a.type === 'run') {
      this.enqueue(room, async () => {
        const ran = await this.shell(room, 'you', a.command, access)
        const ok = ran.code === 0
        this.add(room, { kind: 'note', text: ok ? `Proved: ${a.claim}. \`${a.command}\` exited 0.` : `Still not proved: \`${a.command}\` ${ran.code === null ? ran.how : `exited ${ran.code}`}.`, tone: ok ? undefined : 'bad' })
      })
    } else if (a.type === 'ask') {
      this.add(room, { kind: 'you', text: a.text, to: [a.who] })
      this.enqueue(room, async (gen) => { await this.conversation(room, a.who, { kind: 'reply' }, access, { gen, hops: { n: 0 }, main: this.main(this.store.room(room)) }); this.settle(room) })
    } else if (a.type === 'flow') {
      const meta = this.store.room(room)
      let made: Flow | undefined
      let why = ''
      try { made = meta && this.hooks.flow?.({ ...a.flow, crew: meta.crew, workspace: meta.workspace, access: access === 'full' ? 'workspace' : access, pack: meta.pack }) } catch (e) { why = e instanceof Error ? e.message : String(e) }
      this.add(room, made
        ? { kind: 'note', text: `Created the flow "${made.name}". It is in Flows, where you can change it or turn it off.` }
        : { kind: 'note', text: `The flow could not be created${why ? `: ${why}` : ''}.`, tone: 'bad' })
    } else if (a.type === 'retry') {
      this.enqueue(room, async (gen) => { await this.conversation(room, a.who, { kind: 'retry', tools: a.tools }, access, { gen, hops: { n: 0 }, allow: a.tools, main: this.main(this.store.room(room)) }); this.settle(room) })
    }
    this.changed(room)
  }

  private settle(room: string) {
    const live = this.live(room)
    live.active = null
    live.doing = ''
    this.changed(room)
    const meta = this.store.room(room)
    if (!meta) return
    if (this.waiting(room)) this.hooks.notify(meta.name, 'Needs you', room)
    // A flow says once when it is finished, not after every step.
    else if (!meta.flow) this.hooks.notify(meta.name, 'Done', room)
  }

  private async conversation(room: string, who: string, task: Task, access: Access, ctx: Ctx) {
    let res = await this.turn(room, who, task, access, ctx)
    let rounds = 0
    // Asks over the limits are not sent, but they are said out loud so nobody waits on an answer.
    const skipped: { to: string; ask: string }[] = []
    while (res && res.asks.length) {
      if (ctx.hops.n >= this.maxHops() || ++rounds > this.maxRounds()) { skipped.push(...res.asks); break }
      const asker = res.who
      const now: { to: string; ask: string }[] = []
      let answered = 0
      for (const [i, a] of res.asks.entries()) {
        if (i >= 2 || ctx.hops.n >= this.maxHops()) { now.push(a); continue }
        ctx.hops.n++
        if (await this.turn(room, a.to, { kind: 'answer', from: asker, ask: a.ask }, access, ctx)) answered++
      }
      skipped.push(...now)
      if (!answered) break
      ctx.hops.n++
      res = await this.turn(room, asker, { kind: 'continue', skipped: now.length ? now : undefined }, access, ctx)
    }
    if (skipped.length && (this.gens.get(room) ?? 0) === ctx.gen) {
      this.add(room, { kind: 'note', tone: 'warn', text: `Not asked, to keep one message from running on: ${skipped.map((a) => `${this.name(a.to)} (“${title(a.ask)}”)`).join(', ')}. Ask again if it still matters.` })
    }
  }

  private task(t: Task) {
    if (!t.cut) return this.what(t)
    const so = t.cut.text.length > 2000 ? `…${t.cut.text.slice(-2000)}` : t.cut.text
    return `${this.what(t)}\n\n${this.name(t.cut.who)} started on this and hit its usage limit partway. It got this far:\n${so}\n\nCarry on from there. Do not redo what is already done.`
  }

  private what(t: Task) {
    switch (t.kind) {
      case 'reply': return 'You are up. Reply to the person\'s latest message, and do the work it asks for.'
      case 'answer': return `${this.name(t.from)} asks you: ${t.ask}\n\nAnswer ${this.name(t.from)} directly and completely. Your answer goes straight back to them, so do not ask anyone else.`
      case 'continue': return `Your crewmates answered above. Carry on with the work and reply to the person.${t.skipped ? ` These asks were not sent, to keep the message from running on, so do that part yourself: ${t.skipped.map((a) => `@${a.to} ${title(a.ask)}`).join('; ')}.` : ''}`
      case 'retry': return `You now have permission for: ${t.tools.join(', ')}. Carry on where you stopped.`
      case 'job': return `${this.name(t.from)} brought you in for this: ${t.job}${t.context ? `\n\nWhat ${this.name(t.from)} passed you:\n${t.context}` : ''}\n\nDo it, then end with a few lines on what you did and anything ${this.name(t.from)} needs to know. Your reply goes back to ${this.name(t.from)}, so do not ask anyone else.`
    }
  }

  private host(room: string, me: AgentInfo, crew: AgentInfo[], access: Access, ctx: Ctx): Host {
    return {
      me,
      crew,
      ready: this.agents.filter((a) => !this.why(a.id)),
      nested: (ctx.depth ?? 0) > 0,
      canWrite: access === 'workspace' || access === 'full',
      consult: (to, ask) => this.consult(room, me.id, to, ask, access, ctx),
      bring: (to, job, context) => this.bring(room, me.id, to, job, context, access, ctx),
      image: (prompt, file, size) => this.image(room, me.id, prompt, access, ctx, file, size, crew.some((a) => a.id === 'openai-api')),
      memory: () => this.store.room(room)?.blocks ?? [],
      remember: (title, text) => this.block(room, `note-${uid()}`, title, text, me.id),
      offerFlow: (flow, why) => this.offerFlow(room, me.id, flow, why),
      // Only the agent leading the room offers flows, never in a room that is itself a flow's run.
      // Side by side keeps the tool too, so the lead's instructions do not change between the two.
      lead: me.id === ctx.main && !this.store.room(room)?.flow,
    }
  }

  // A flow an agent thinks the person would want, shown as a card with Create flow and Not now.
  // One offer per room: a second is refused, so suggestions never pile up.
  private offerFlow(room: string, who: string, flow: Extract<DecideAction, { type: 'flow' }>['flow'], why: string) {
    const events = this.store.events(room)
    if (events.some((e) => e.kind === 'decide' && e.options.some((o) => o.action.type === 'flow'))) {
      return 'A flow was already offered in this room. Do not offer another; carry on with the work.'
    }
    const steps = flow.steps.map((s, i) => `${i + 1}. ${s.text}`).join(' ')
    const when = flow.every ? schedule(flow).toLowerCase() : 'when you run it'
    this.add(room, {
      kind: 'decide',
      text: `${this.name(who)} suggests a flow: "${flow.name}", running ${when}. ${steps}${why ? ` Why: ${why}` : ''}`,
      options: [{ label: 'Create flow', action: { type: 'flow', flow } }, { label: 'Not now', action: { type: 'accept' } }],
    })
    return 'Offered. The person sees a card and can create the flow with one click; do not ask again.'
  }

  private async consult(room: string, from: string, to: string, ask: string, access: Access, ctx: Ctx, models?: Record<string, string>, quiet = false, label?: string, size?: string) {
    if (++ctx.hops.n > this.maxHops()) throw new Error('This message has used the handoffs your limit in Settings allows. Finish with what you have.')
    const r = await this.turn(room, to, { kind: 'answer', from, ask, via: 'tool', quiet, label, size }, access, { ...ctx, arena: undefined, depth: (ctx.depth ?? 0) + 1, models })
    if (!r?.text) throw new Error(`${this.name(to)} could not answer right now.`)
    return r.text
  }

  // A crewmate joins for one piece of work: a line says so, it works in the room as itself, and it
  // steps out when done. Its report goes back to the agent that brought it in.
  private async bring(room: string, from: string, to: string, job: string, context: string | undefined, access: Access, ctx: Ctx) {
    if (++ctx.hops.n > this.maxHops()) throw new Error('This message has used the handoffs your limit in Settings allows. Finish with what you have.')
    this.add(room, { kind: 'joined', who: to, by: from, task: job.slice(0, 200), ...within(ctx) })
    const r = await this.turn(room, to, { kind: 'job', from, job, context }, access, { ...ctx, arena: undefined, depth: (ctx.depth ?? 0) + 1 })
    this.add(room, { kind: 'left', who: r?.who ?? to, ...within(ctx) })
    if (!r?.text) throw new Error(`${this.name(to)} could not take this on right now.`)
    return r.text
  }

  private async image(room: string, from: string, prompt: string, access: Access, ctx: Ctx, file?: string, size?: string, api = false) {
    const meta = this.store.room(room)
    if (!meta) throw new Error('The room is gone')
    const path = target(meta.workspace, prompt, file)
    const key = this.store.keys().openai
    let by = 'codex'
    let usage: Usage | undefined
    // The OpenAI key draws only when it is in the room; otherwise Codex, the crewmate, does.
    if (api && key && !this.why('openai-api')) {
      by = 'openai-api'
      const live = this.live(room)
      live.doing = `Making an image for ${this.name(from)}`
      this.changed(room)
      usage = await openaiImage(key, prompt, path, size)
      this.store.record(by, room, usage)
      this.hooks.emit('ledger', this.ledger())
    } else {
      const ask = `Generate this image with your image tool and save it as ${path}${size ? ` at ${size}` : ''}. Reply with the path only.\n\nImage: ${prompt}`
      // Quiet: the image itself is what the room shows, not the instruction that produced it.
      // The person's own Codex model draws the image unless they picked one for images.
      const said = await this.consult(room, from, 'codex', ask, access, ctx, this.store.settings.imageModel ? { codex: this.store.settings.imageModel } : undefined, true, prompt, size).catch((e: Error) => e.message)
      if (!existsSync(path)) throw new Error(`The image was not saved. ${said.slice(0, 300)}`)
    }
    this.add(room, { kind: 'image', by, for: from, prompt, path, size, usage, ...within(ctx) })
    return `Saved ${relative(meta.workspace, path)}`
  }

  private outside(room: string, who: string, r: Reach, a: Extract<Act, { t: 'cmd' }>, where: { inside?: { turn: string; mark: number } }) {
    if (!this.agent(r.id)) return
    this.add(room, {
      kind: 'hands', from: who, to: r.id, via: 'cli', ask: (r.ask || a.command).slice(0, 2000), answer: clean(a.out ?? '').trim(), acts: [],
      ...(a.exit ? { error: `The command ended with exit code ${a.exit}.` } : {}), ...where,
    })
  }

  private keep(room: string, who: string, r: Result) {
    this.store.update(room, (m) => {
      m.sessions[who] = r.session!
      if (r.meter) (m.meters ??= {})[who] = { ...r.meter, session: r.session! }
    })
  }

  private async turn(room: string, who: string, task: Task, access: Access, ctx: Ctx): Promise<Said | null> {
    const meta = this.store.room(room)
    if (!meta || (this.gens.get(room) ?? 0) !== ctx.gen) return null
    const blocked = this.why(who)
    if (blocked) {
      return this.handOn(room, meta, who, task, access, ctx, blocked, this.store.spent[who]?.until)
    }
    const me = this.agent(who)!
    const crew = meta.crew.map((id) => this.agent(id)).filter((a): a is AgentInfo => !!a)
    if (!crew.some((a) => a.id === who)) crew.unshift(me)
    // Rooms that had Expert on before starting points existed get theirs on their next turn.
    if (meta.studio && !meta.sparks) this.store.update(room, (m) => Object.assign(m, this.inspire(room)))
    const pack = this.hooks.packs().find((p) => p.id === meta.pack)
    const session = meta.sessions[who]
    // Native sessions, including ACP agents that advertise resume, receive only the delta.
    const resumed = !!session && (['claude', 'codex', 'grok', 'antigravity'].includes(who) || !!def(who)?.acp)
    const events = this.store.events(room)
    // The log is live and grows while the agent works; only what it was sent counts as heard.
    const upto = events.length
    // Crewmates who are out right now are named in the request, not the protocol, so the cached
    // protocol stays the same when someone hits a limit and comes back.
    const out = meta.crew.filter((id) => id !== who && this.why(id)).map(this.name)
    // The checklist goes with the person's message once: not again on a continue or a retry of it.
    const asked = meta.studio && task.kind !== 'continue' && task.kind !== 'retry' ? events.findLast((e) => e.kind === 'you') : undefined
    const checks = asked?.kind === 'you' ? studioChecks(task.kind === 'answer' || task.kind === 'job' ? `${asked.text}\n${task.kind === 'answer' ? task.ask : task.job}` : asked.text) : ''
    const ask = this.task(task) + (out.length ? `\n(Out right now, so do not ask them: ${out.join(', ')}.)` : '') + (checks ? `\n\n${checks}` : '')
    // Only the agent following the conversation reads it. Anyone joining for a task, a question
    // or because the person named them gets a briefing, which costs a fraction of the log.
    const briefed = !ctx.arena && !!ctx.main && who !== ctx.main
    // Someone the person named, or who is carrying on after crewmates answered, also gets the last
    // few lines of the room, so a follow-up makes sense; a job or a question does not need them.
    const recent = briefed && (task.kind === 'reply' || task.kind === 'continue') ? events.slice(-12).map((e) => line(e, this.name)).filter((l): l is string => !!l).slice(-8) : []
    const p = briefed ? briefing(meta, events, who, ask, resumed, recent) : prompt(meta, events, who, ask, this.name, resumed)
    // What a briefing left out: the conversation this agent would otherwise have been sent.
    const spared = briefed ? Math.max(0, prompt(meta, events, who, ask, this.name, resumed).text.length - p.text.length) : 0

    const live = this.live(room)
    const lt: LiveTurn = { id: uid(), who, kind: task.kind === 'answer' ? 'hands' : 'say', from: task.kind === 'answer' ? task.from : undefined, ask: task.kind === 'answer' ? task.ask : undefined, arena: ctx.arena, text: '', acts: [], started: Date.now(), image: task.kind === 'answer' && task.quiet ? true : undefined, label: task.kind === 'answer' ? task.label : undefined, size: task.kind === 'answer' ? task.size : undefined }
    live.turns.push(lt)
    live.active = who
    live.doing = task.kind === 'answer' ? `${me.short} is answering ${this.name(task.from)}` : task.kind === 'continue' ? `${me.short} is reading the answers` : `${me.short} is working`
    if (task.kind === 'answer') live.cable = { from: task.from, to: who, at: Date.now() }
    this.changed(room)

    // Help this turn calls for is shown inside it, where it was asked for, not above it.
    const inner: Ctx = !ctx.host && !ctx.arena && lt.kind === 'say' ? { ...ctx, host: { turn: lt.id, mark: () => lt.text.length } } : ctx
    const tools = this.hands && me.via === 'cli' && BORROWS.has(who)
      ? [...kit(this.host(room, me, crew, access, inner)), ...this.gated(room, who, access, (this.hooks.tools?.(who, meta.workspace, access, room) ?? []).filter((t) => meta.studio || !t.name.startsWith('expert_')))]
      : []
    const http = me.via !== 'cli'
    // A model behind an API has no file tools of its own, so the room gives it some.
    const bench = http ? this.bench(room, who, access) : undefined
    const fails = new Map<string, number>()
    const loop = this.store.settings.limits?.failures || 0
    let looped = ''
    const system = protocol(meta, me, crew, access, pack, tools.map((t) => t.name), this.store.settings.habits, ctx.main ?? this.main(meta), meta.studio ? meta.design ?? [] : null)
    // A resumed session already has the protocol; it goes again only when it changed. The mark
    // is kept with the room, so restarting Lunchbox does not send every session its rules twice.
    const sent = createHash('sha1').update(system).digest('hex').slice(0, 16)
    const saving = this.store.settings.saving ?? {}
    // Long test, build and install output is shortened on its way to Claude Code. Only where
    // commands already run without asking: the person is never shown a command they did not see.
    let cut = 0
    const shorten = who === 'claude' && saving.trim !== false
    const watch: Watch | undefined = shorten && (access === 'workspace' || access === 'full') ? { kind: 'shorten', dir: outputs(room), cut: (n) => { cut += n } } : undefined
    // Whether this turn finds its session cached only because the room kept it so.
    const warm = this.warmth.get(`${room}:${who}`)
    const warmed = !!warm?.pinged && warm.session === session && Date.now() > warm.at + warm.ttl * 1000 && Date.now() < warm.pinged + warm.ttl * 1000
    // Claude Code on a subscription caches for an hour, and writing an hour entry costs twice
    // the input price against 1.25 times for five minutes. The hour pays for itself when a person
    // may take a while to answer. Work nobody is waiting on, a flow or a crewmate called for one
    // job, has its next step seconds away, so its session caches for five minutes. That is
    // decided when a session starts and kept for its life: a request asking for one lifetime does
    // not find entries written for the other, and would write the whole session again.
    const natural = this.store.lifetimes[who]
    const unattended = !!meta.flow || task.kind === 'answer' || task.kind === 'job'
    const short = who === 'claude' && (resumed ? meta.quick?.[who] === session : unattended && saving.warm !== false)
    this.cool(room, who)
    // Messages the person sends while this turn runs reach the agent between its steps instead
    // of waiting for the turn to end: Claude Code through its after-step hook, HTTP agents through
    // their own loop. The message joins the room inside this turn, where the agent read it.
    const midway = !ctx.host && !ctx.arena && lt.kind === 'say' && !meta.flow && (who === 'claude' || http)
    const inbox = midway ? () => {
      const list = this.live(room).queued ?? []
      if (!list.length) return null
      for (const q of list) {
        this.unqueue(room, q.id)
        this.add(room, { kind: 'you', text: q.text, files: q.files, inside: { turn: lt.id, mark: lt.text.length } })
      }
      const said = list.map((q) => q.text + (q.files?.length ? `\n\nAttached: ${q.files.join(', ')}` : '')).join('\n\n')
      return `The person sent this while you were working. Take it into account from here, and keep going unless it asks you to stop:\n\n${said}`
    } : undefined
    // In Auto, Claude Code runs commands without asking anyone. The room's mode is put in front
    // of each one: inside the folder they run as before, and one that reaches the internet,
    // leaves the folder or is dangerous waits for a yes in the room, like any other command.
    // In every mode, a command that would start another agent, or a second copy of this one, is
    // turned down with the way to reach that agent that shows in the room.
    const bins = binsOf(this.agents)
    const nested = (ctx.depth ?? 0) > 0
    const held = tools.map((t) => t.name)
    const guard: Guard | undefined = who === 'claude' ? async (command, cwd) => {
      const r = reach(command, bins)
      const target = r && this.agent(r.id)
      if (target) return instead(me, target, { inCrew: meta.crew.includes(target.id), tools: held, nested })
      if (access !== 'workspace') return null
      const root = meta.workspace
      const memory = this.allowed.get(root) ?? new Set<string>()
      this.allowed.set(root, memory)
      // Claude reports its real folder, so a workspace reached through a link is resolved too.
      const real = (p: string) => { try { return realpathSync(p) } catch { return p } }
      const v = decide(access, command, real(cwd || root), real(root), memory)
      if (v.decision === 'allow') return null
      if (v.decision === 'deny') return `Lunchbox did not run this: it ${v.reason}.`
      const a = await this.permit(room, who, command, v)
      if (a === 'always') memory.add(prefix(command))
      return a === 'deny' ? 'The person declined this command. Carry on without it, or ask them what to do instead.' : null
    } : undefined
    // Granted last, with nothing between it and the turn that could fail and leave it open.
    const grant = this.hands && (tools.length || watch || guard || (inbox && who === 'claude')) ? this.hands.grant(tools, watch, inbox, guard) : null
    const running = run(who, {
      permission: async (title) => (await this.permit(room, who, title, { kind: 'write', decision: 'ask', reason: 'the agent asks to use a tool' }, false, { text: title, always: 'This request only' })) !== 'deny',
      prompt: http ? p.tail : p.text, history: http ? p.history : undefined, cacheKey: `${room}:${who}`, system, fresh: !resumed || meta.protos?.[who] !== sent, cwd: meta.workspace, access,
      model: ctx.models?.[who] || this.store.settings.models[who] || me.model, session: resumed ? session : undefined, meter: resumed && meta.meters?.[who]?.session === session ? meta.meters[who] : undefined, allow: ctx.allow, hands: grant?.url || undefined, bench,
      hook: grant?.hook || undefined, outputs: shorten ? outputs(room) : undefined, effort: this.store.settings.effort?.[who], lean: saving.lean, short,
      inbox: grant?.hook || http ? inbox : undefined, unload: this.store.settings.unload, ownBrowser: held.includes('browser_open'), limits: this.store.settings.limits,
      env: me.via === 'cli' ? refusals(me, this.agents, meta.crew, held, nested) : undefined, front: this.front || undefined,
    }, this.store.keys(), (u) => {
      if (u.text !== undefined) lt.text = u.text
      else if (u.delta) lt.text += u.delta
      if (u.acts) {
        lt.acts.push(...u.acts)
        lt.now = undefined
        live.doing = `${me.short} is thinking`
        // The loop guard: the same command failing three times means the agent is going round in
        // circles, spending the plan. Stop the turn and let the person decide.
        for (const a of u.acts) {
          // An edit in between means the agent is fixing, not looping; a pass clears the count.
          if (a.t === 'edit') { fails.clear(); continue }
          // An agent that got to another one through its own shell anyway: the room shows what
          // came back, so the person never has only "I checked with Grok" to go on.
          const r = a.t === 'cmd' && !(a.out ?? '').includes(REFUSED) ? reach(a.command, bins) : null
          if (r && a.t === 'cmd') this.outside(room, who, r, a, inner.host?.turn === lt.id ? { inside: { turn: lt.id, mark: lt.text.length } } : within(ctx))
          if (a.t !== 'cmd' || a.exit === null) continue
          if (a.exit === 0) { fails.delete(a.command); continue }
          const n = (fails.get(a.command) ?? 0) + 1
          fails.set(a.command, n)
          if (loop && n >= loop && !looped) { looped = a.command; running.stop() }
        }
      }
      for (const s of u.agents ?? []) {
        const at = lt.acts.findIndex((a) => a.t === 'agent' && a.id === s.id)
        if (at >= 0) lt.acts[at] = s
        else lt.acts.push(s)
      }
      if (u.tokens) lt.tokens = u.tokens
      if (u.working) {
        // Paths inside the room's folder read from the folder down.
        const now = u.working.split('/private' + meta.workspace + '/').join('').split(meta.workspace + '/').join('')
        live.doing = sentence(me.short, now)
        lt.now = now.slice(0, 120)
      }
      else if (u.working === '') { lt.now = undefined; live.doing = `${me.short} is writing` }
      this.changed(room)
    })
    const procs = this.procs.get(room) ?? new Set()
    this.procs.set(room, procs)
    procs.add(running)
    let r: Result
    // A launch can throw, a full disk while writing the prompt file say. The turn still ends here,
    // and the room's queue reports what broke.
    try {
      r = await running.done
      // Whatever a tool or model leaves in its output that was never meant to be read goes here,
      // before the reply is shown, stored, remembered or handed to another agent.
      r = { ...r, text: clean(r.text) }
    } finally {
      grant?.revoke()
      procs.delete(running)
      live.turns = live.turns.filter((t) => t !== lt)
      if (live.active === who) live.active = live.turns[live.turns.length - 1]?.who ?? null
      this.changed(room)
    }
    if (looped) {
      this.store.record(who, room, r.usage)
      this.hooks.emit('ledger', this.ledger())
      if (r.session && me.via === 'cli') this.keep(room, who, r)
      this.flushed.delete(lt.id)
      this.add(room, { kind: 'say', who, text: clean(lt.text).trim(), acts: r.acts.length ? r.acts : lt.acts, usage: r.usage, ms: r.ms })
      const other = this.fallback(meta, who)
      this.add(room, {
        kind: 'decide',
        text: `${me.short} ran \`${looped}\` ${loop} times and it failed each time, so Lunchbox paused it, as your limit in Settings says.`,
        options: [
          { label: 'Try another way', action: { type: 'ask', who, text: `@${who} \`${looped}\` failed ${loop} times. Step back, find the cause first, and try a different approach. Say what you changed.` } },
          ...(other ? [{ label: `Hand it to ${this.name(other)}`, action: { type: 'ask' as const, who: other, text: `@${other} ${me.short} got stuck: \`${looped}\` failed ${loop} times. Look at why and fix it.` } }] : []),
          { label: 'Leave it', action: { type: 'accept' } },
        ],
      })
      return null
    }

    if (r.usage.input + r.usage.output + r.usage.cached > 0) {
      // What Lunchbox kept out of this turn, in tokens at about four characters each: memory the
      // agent already had, conversation a briefing stood in for, and command output it shortened.
      const lean: Partial<Usage> = { kept: Math.max(0, Math.round((p.full - p.sent + spared) / 4)), cut: Math.round(cut / 4) }
      // A session the room kept cached past its lifetime: what it read beyond the part every
      // session shares would have been written again.
      // The shared part is taken at the most any new session has read of it, so this counts low.
      const base = meta.bases?.[who]
      if (warmed && r.first && base !== undefined && r.first.read > r.first.written) lean.held = Math.max(0, r.first.read - Math.max(base, this.store.shared[who] ?? 0))
      const price = rates(who, r.model ?? '', warm?.ttl)
      if (price) {
        lean.spared = (lean.kept ?? 0) * price.input
        lean.trimmed = (lean.cut ?? 0) * price.input
        lean.warmed = (lean.held ?? 0) * (price.write - price.read)
      }
      // Only where Claude Code is known to ask for the hour when left alone.
      if (short && natural === 3600 && r.quick) lean.warmed = (lean.warmed ?? 0) + r.quick
      for (const k of ['kept', 'cut', 'held', 'spared', 'trimmed', 'warmed'] as const) if (!lean[k]) delete lean[k]
      Object.assign(r.usage, lean)
      this.store.record(who, room, r.usage)
      this.hooks.emit('ledger', this.ledger())
      this.hooks.turned?.(who, r.usage)
    }
    // Only a failure to pick the session up again: an error that merely says "invalid" or "not
    // found", a bad key or a missing model, used to throw the session away and run the turn twice.
    if (resumed && r.error && !r.text && !r.limit && LOST_SESSION.test(r.error)) {
      this.store.update(room, (m) => { delete m.sessions[who] })
      return this.turn(room, who, task, access, ctx)
    }
    const stopped = (this.gens.get(room) ?? 0) !== ctx.gen || r.error === 'Stopped'
    if (stopped) {
      const already = this.flushed.delete(lt.id)
      if (lt.text.trim() && !already) this.add(room, { kind: 'say', who, text: clean(lt.text).trim(), acts: r.acts, error: 'Stopped' })
      return null
    }
    if (r.session && me.via === 'cli') this.keep(room, who, r)
    // A new session's first request reads the shared part from cache. Where even that had run
    // out, everything it sent counts as shared, so a later saving can only be counted low.
    if (who === 'claude' && r.session && r.first && !resumed) {
      const shared = r.first.read || r.first.written
      this.store.update(room, (m) => { (m.bases ??= {})[who] = shared })
      if (r.first.read > (this.store.shared[who] ?? 0)) {
        this.store.shared[who] = r.first.read
        this.store.saveState()
      }
    }
    const ttl = r.usage.ttl ?? warm?.ttl
    if (who === 'claude' && !short && r.usage.ttl && r.usage.ttl !== natural) {
      this.store.lifetimes[who] = r.usage.ttl
      this.store.saveState()
    }
    if (short && !resumed && r.session) this.store.update(room, (m) => { (m.quick ??= {})[who] = r.session! })
    // Only a session the person is talking to is worth keeping warm for them.
    if (who === 'claude' && r.session && r.last && ttl && !r.error && !r.limit && saving.warm !== false && !unattended) {
      this.keepWarm(room, who, { session: r.session, model: r.model, access, tools, at: Date.now(), ttl, size: r.last.read + r.last.written, short })
    }

    // A reply that got partway before the limit is kept, and the limit still counts.
    if (r.text && r.limit) {
      this.store.spent[who] = { until: r.limit.until, reason: 'limit' }
      this.store.saveState()
      this.hooks.emit('ledger', this.ledger())
    }
    if (!r.text && (r.limit || r.error)) {
      if (r.error) r.error = plain(r.error)
      if (r.limit) this.store.spent[who] = { until: r.limit.until, reason: r.error ?? 'limit' }
      else this.store.health[who] = r.error!
      this.store.saveState()
      if (r.limit) this.hooks.emit('ledger', this.ledger())
      else this.refresh()
      // Edits and commands from before the failure stay on the record, so whoever takes over and
      // the proof check know about them.
      if (r.acts.length) this.add(room, { kind: 'say', who, text: '', acts: r.acts, usage: r.usage, arena: ctx.arena, ms: r.ms })
      return this.handOn(room, meta, who, task, access, ctx, r.limit ? 'hit its limit' : r.error!, r.limit?.until)
    }
    if (this.store.health[who]) {
      delete this.store.health[who]
      this.store.saveState()
      this.refresh()
    }

    const handles = crew.filter((a) => a.id !== who).map((a) => a.id)
    const parsed = task.kind === 'answer' || task.kind === 'job' || ctx.arena ? { asks: [], text: r.text } : asks(r.text, handles)
    let event: Event
    if (task.kind === 'answer') {
      const hands = { kind: 'hands' as const, from: task.from, to: who, ask: task.ask, answer: r.text, acts: r.acts, usage: r.usage, ms: r.ms, via: task.via, ...within(ctx) }
      if (task.quiet) event = { ...hands, id: uid(), at: Date.now() }
      else {
        event = this.add(room, hands)
        this.block(room, `answer-${event.id}`, `${me.short} for ${this.name(task.from)}: ${task.ask.slice(0, 60)}`, r.text, who)
      }
    } else {
      const draft = { kind: 'say' as const, who, text: parsed.text || (parsed.asks.length ? `Asking ${parsed.asks.map((a) => this.name(a.to)).join(' and ')}.` : r.text), acts: r.acts, usage: r.usage, arena: ctx.arena, ms: r.ms,
        ...(inner.host?.turn === lt.id ? { turn: lt.id } : within(ctx)),
        // A CLI can fail after writing part of its answer: the text is kept and the failure shown under it.
        ...(r.error && !r.limit ? { error: plain(r.error) } : {}) }
      const proof = check(draft.text, [...events, { ...draft, id: '', at: 0 }], !!meta.studio && tools.length > 0)
      event = this.add(room, proof.length ? { ...draft, proof } : draft)
      // An unproved look stays a mark on the message. Only command claims ask the person to act.
      const bad = proof.find((x) => !x.ok && x.claim !== 'it looks right')
      if (bad) {
        const cmd = suggest(bad.claim, meta.workspace)
        this.add(room, {
          kind: 'decide',
          text: `${me.short} says ${bad.claim}, but ${bad.text.replace(/`/g, '')}.`,
          options: [
            ...(cmd ? [{ label: `Run ${cmd}`, action: { type: 'run' as const, command: cmd, claim: bad.claim } }] : []),
            { label: `Ask ${me.short} to prove it`, action: { type: 'ask' as const, who, text: `@${who} prove that ${bad.claim}: run the check and show the result.` } },
            { label: 'Accept anyway', action: { type: 'accept' as const } },
          ],
        })
      }
    }
    // Only a turn that happened counts as delivered: memory and savings move on success.
    this.store.update(room, (m) => {
      // A briefing is not the log: heard stays put, so an agent that later follows the room gets
      // what it missed, and seen only counts the memory it was actually sent.
      if (!briefed) m.heard[who] = upto
      m.seen[who] = briefed ? { ...m.seen[who], ...p.seen } : p.seen
      m.saved.full += p.full
      m.saved.sent += p.sent
      if (me.via === 'cli') (m.protos ??= {})[who] = sent
    })

    const edited = r.acts.filter((a) => a.t === 'edit').map((a) => (a as { path: string }).path)
    if (edited.length) {
      const prev = meta.blocks.find((b) => b.id === 'files')?.text.split('\n').filter(Boolean) ?? []
      const all = [...new Set([...prev, ...edited])].sort()
      if (all.length !== prev.length) this.block(room, 'files', 'Changed files', all.join('\n'), who)
    }
    if (access === 'ask' && r.denied.length) {
      this.add(room, {
        kind: 'decide',
        text: `${me.short} was not allowed to use ${r.denied.join(', ')}.`,
        options: [{ label: 'Allow and carry on', action: { type: 'retry', who, tools: r.denied } }, { label: 'Keep it read only', action: { type: 'accept' } }],
      })
    }
    // A reply cut off by a limit is kept above, and the task carries on with someone else.
    if (r.limit && !ctx.arena) return this.handOn(room, meta, who, { ...task, cut: { who, text: r.text } }, access, ctx, 'hit its limit', r.limit.until)
    return { who, text: r.text, asks: parsed.asks }
  }

  // Passes a task on after its agent stopped: to the next one in line, or to the person once the
  // crew has handed it round too often.
  private handOn(room: string, meta: RoomMeta, who: string, task: Task, access: Access, ctx: Ctx, reason: string, until?: number): Promise<Said | null> | null {
    // In side by side everyone is already answering, so a failed slot stays empty and says why.
    ctx.tried = (ctx.tried ?? new Set()).add(who)
    const next = ctx.arena ? null : this.fallback(meta, who, task.kind === 'answer' || task.kind === 'job' ? task.from : undefined, ctx.tried)
    if (next && ctx.main === who) ctx.main = next
    this.add(room, { kind: 'wall', from: who, to: next ?? '', arena: ctx.arena, until, reason, ...within(ctx) })
    if (next && ++ctx.hops.n <= this.maxHops()) return this.turn(room, next, task, access, ctx)
    if (!next && !ctx.arena && !ctx.host && !ctx.depth && (this.gens.get(room) ?? 0) === ctx.gen) {
      // An auth failure after a quota failure must not lose the interrupted task.
      const limited = [...ctx.tried].map((id) => ({ who: id, until: this.store.spent[id]?.until })).filter((r): r is { who: string; until: number } => !!r.until && r.until > Date.now()).sort((a, b) => a.until - b.until)[0]
      if (limited) this.pauseForQuota(room, limited.who, task, access, limited.until)
    }
    if (next) this.add(room, { kind: 'decide', text: `The crew handed this on ${this.maxHops()} times in one go, the limit set in Settings, so Lunchbox paused it here.`, options: [{ label: 'Keep going', action: { type: 'ask', who: next, text: `@${next} carry on from where the crew left off.` } }, { label: 'Leave it', action: { type: 'accept' } }] })
    return null
  }

  private cancelResume(room: string) {
    if (!this.store.room(room)?.resume) return
    this.store.update(room, (m) => { delete m.resume })
    this.hooks.emit('room:meta', this.store.room(room))
    this.scheduleResume()
  }

  private pauseForQuota(room: string, who: string, task: Task, access: Access, until: number) {
    if (this.store.settings.autoResume === false) return
    const event = this.store.events(room).findLast((e) => e.kind === 'you')?.id
    if (!event || !Number.isFinite(until)) return
    this.store.update(room, (m) => { m.resume = { who, task, access, at: Math.max(Date.now() + 1000, until), event } })
    this.add(room, { kind: 'note', text: 'Waiting for usage to reset. Lunchbox will resume this task automatically. Stop or send a new message to cancel.' })
    this.hooks.emit('room:meta', this.store.room(room))
    this.scheduleResume()
  }

  private scheduleResume() {
    clearTimeout(this.resumeTimer)
    if (this.store.settings.autoResume === false) return
    const due = this.store.list().filter((m) => m.resume && !m.archived).map((m) => m.resume!.at)
    if (!due.length) return
    // Short checks also handle system sleep and changed quota readings without oversized timers.
    this.resumeTimer = setTimeout(() => this.resumeDue(), Math.max(1000, Math.min(60_000, Math.min(...due) - Date.now())))
    this.resumeTimer.unref()
  }

  autoResumeChanged() {
    if (this.store.settings.autoResume === false) {
      for (const m of this.store.list()) if (m.resume) this.cancelResume(m.id)
    }
    this.scheduleResume()
  }

  resumeDue(now = Date.now()) {
    if (this.store.settings.autoResume === false) return
    for (const meta of this.store.list()) {
      const r = meta.resume
      if (!r || r.at > now || meta.archived || (this.pending.get(meta.id) ?? 0) > 0) continue
      if (this.store.events(meta.id).findLast((e) => e.kind === 'you')?.id !== r.event) { this.cancelResume(meta.id); continue }
      const spent = this.store.spent[r.who]
      if (spent && spent.until > now) { this.store.update(meta.id, (m) => { m.resume!.at = spent.until }); continue }
      // Missing, disabled or over-budget agents need a person, not a retry loop.
      if (this.why(r.who)) continue
      this.cancelResume(meta.id)
      this.enqueue(meta.id, async (gen) => {
        if (this.live(meta.id).queued.length || this.store.events(meta.id).findLast((e) => e.kind === 'you')?.id !== r.event) return
        this.add(meta.id, { kind: 'note', text: `${this.name(r.who)} is back. Resuming the interrupted task.` })
        await this.conversation(meta.id, r.who, r.task, r.access, { gen, hops: { n: 0 }, main: r.who })
        this.settle(meta.id)
      })
    }
    this.scheduleResume()
  }

  // The room's folder for an agent that talks over HTTP, held to the room's mode: a command the
  // mode allows runs straight away and shows as a step of the turn, one that needs a yes is put
  // to the person in the room like any other, and an edit in Ask mode waits for the same yes.
  private quiet = new Map<string, Set<string>>()
  private bench(room: string, who: string, access: Access): Bench {
    const meta = this.store.room(room)!
    const root = meta.workspace
    const memory = this.allowed.get(root) ?? new Set<string>()
    this.allowed.set(root, memory)
    return {
      root, access,
      run: async (command) => {
        if (decide(access, command, root, root, memory).decision === 'ask') {
          const ran = await this.shell(room, who, command, access)
          return { code: ran.code, out: ran.out, how: ran.how, reason: ran.verdict.reason }
        }
        const id = uid()
        const ids = this.quiet.get(room) ?? new Set<string>()
        this.quiet.set(room, ids)
        ids.add(id)
        try {
          const ran = await execute({ id, command, cwd: root, root, access, memory }, { verdict() {}, start() {}, out() {} })
          return { code: ran.code, out: ran.out, how: ran.how, reason: ran.verdict.reason }
        } finally { ids.delete(id) }
      },
      confirm: async (what) => {
        if (memory.has(EDITS)) return true
        const a = await this.permit(room, who, what, { kind: 'write', decision: 'ask', reason: 'changes a file in the folder' }, true)
        if (a === 'always') memory.add(EDITS)
        return a !== 'deny'
      },
    }
  }

  // A question for the person about something an agent is about to do by itself: a command of
  // its own, an edit, a connected tool. It shows in the room like a command waiting for a yes.
  private async permit(room: string, who: string, what: string, verdict: Verdict, edit = false, asks?: LiveRun['asks']): Promise<Answer> {
    const meta = this.store.room(room)!
    const live = this.live(room)
    const lr: LiveRun = { id: uid(), who, command: what, cwd: meta.workspace, state: 'asking', edit: edit || undefined, asks, out: '', started: Date.now(), verdict }
    live.runs.push(lr)
    this.hooks.notify(meta.name, edit ? `Allow ${this.name(who)} to ${what[0].toLowerCase()}${what.slice(1)}?` : `Allow \`${what}\`?`, room)
    // A flow often runs with nobody at the computer: the question counts as a no after a while.
    if (meta.flow) setTimeout(() => { if (live.runs.includes(lr)) kill(lr.id) }, FLOW_ASK).unref()
    this.changed(room)
    const a = await ask(lr.id)
    live.runs = live.runs.filter((x) => x !== lr)
    this.changed(room)
    return a
  }

  // Tools from outside the room, held to its mode. In Ask, a connected tool can write anywhere,
  // so each one waits for a yes the first time. In Auto, the browser opens a site outside this
  // computer only after a yes for that site, or for every site with Always.
  private gated(room: string, who: string, access: Access, tools: Tool[]): Tool[] {
    if (access !== 'ask' && access !== 'workspace') return tools
    const meta = this.store.room(room)!
    const memory = this.allowed.get(meta.workspace) ?? new Set<string>()
    this.allowed.set(meta.workspace, memory)
    const yes = async (key: string, all: string, what: string, verdict: Verdict, asks: LiveRun['asks']) => {
      if (memory.has(key) || memory.has(all)) return
      const a = await this.permit(room, who, what, verdict, true, asks)
      if (a === 'deny') throw new Error('The person declined this. Carry on without it, or ask them what to do instead.')
      memory.add(a === 'always' ? all : key)
    }
    return tools.map((t) => {
      if (access === 'ask') return { ...t, run: async (args) => { await yes(`\u0000tool:${t.name}`, '\u0000tools', `Use the tool ${t.name.replace(/_/g, ' ')}`, { kind: 'outside', decision: 'ask', reason: 'uses a tool you connected, which can reach outside the folder' }, { text: 'Ask mode checks with you before a tool you connected is used. Allow this one?', always: 'Allow every connected tool here' }); return t.run(args) } }
      if (t.name !== 'browser_open') return t
      return { ...t, run: async (args) => {
        const host = siteOf(String(args.url ?? ''))
        if (host) await yes(`\u0000site:${host}`, '\u0000sites', `Open ${host} in the browser`, { kind: 'network', decision: 'ask', reason: 'opens a site on the internet' }, { text: 'Auto asks the first time the browser opens a site outside this computer. Allow this one?', always: 'Allow every site here' })
        return t.run(args)
      } }
    })
  }

  shell(room: string, who: string, command: string, access: Access): Promise<Ran> {
    const meta = this.store.room(room)!
    const live = this.live(room)
    const lr: LiveRun = { id: uid(), who, command, cwd: meta.workspace, state: 'checking', out: '', started: Date.now() }
    live.runs.push(lr)
    this.changed(room)
    const memory = this.allowed.get(meta.workspace) ?? new Set<string>()
    this.allowed.set(meta.workspace, memory)
    return execute({ id: lr.id, command, cwd: meta.workspace, root: meta.workspace, access, memory }, {
      verdict: (v) => {
        lr.verdict = v
        lr.state = v.decision === 'ask' ? 'asking' : 'running'
        if (v.decision === 'ask') this.hooks.notify(meta.name, `Allow \`${command}\`?`, room)
        // A flow often runs with nobody at the computer. The question stays open for a while in
        // case someone is, then counts as a no, so the flow carries on instead of waiting forever.
        if (v.decision === 'ask' && meta.flow) setTimeout(() => { if (lr.state === 'asking') kill(lr.id) }, FLOW_ASK).unref()
        this.changed(room)
      },
      start: () => { lr.state = 'running'; this.changed(room) },
      out: (t) => { lr.raw = ((lr.raw ?? '') + t).slice(-20000); lr.out = tidy(lr.raw); this.changed(room) },
    }).then((ran) => {
      this.add(room, { kind: 'run', who, command, cwd: meta.workspace, verdict: ran.verdict, code: ran.code, ms: ran.ms, out: tidy(ran.out).slice(-6000), how: ran.how })
      return ran
    }).finally(() => {
      // Also when the command could not be judged or started, or the room would stay busy.
      live.runs = live.runs.filter((x) => x !== lr)
      this.changed(room)
    })
  }

  ledger() {
    return { ...this.store.totals(), spent: this.store.spent, budgets: this.store.settings.budgets }
  }

  skill(room: string): Skill | null {
    const meta = this.store.room(room)
    if (!meta) return null
    const events = this.store.events(room)
    const brief = events.find((e) => e.kind === 'you')
    if (!brief || brief.kind !== 'you') return null
    const steps = plan(events).map((s) => s.text)
    if (!steps.length) {
      for (const e of events) {
        if (e.kind === 'hands') steps.push(`Ask ${this.name(e.to)}: ${e.ask}`)
        if (e.kind === 'say') for (const a of e.acts) if (a.t === 'cmd' && a.exit === 0 && /test|build|lint|check|deploy/i.test(a.command)) steps.push(`Run \`${a.command}\``)
      }
    }
    const skill: Skill = { id: uid(), name: meta.name, brief: brief.text, steps: [...new Set(steps)].slice(0, 12), crew: meta.crew, pack: meta.pack, from: room, created: Date.now() }
    this.store.skills = [skill, ...this.store.skills.filter((s) => s.name !== skill.name)]
    this.store.saveSkills()
    this.hooks.emit('skills', this.store.skills)
    return skill
  }

  search(q: string): Hit[] {
    const needle = q.trim().toLowerCase()
    if (needle.length < 2) return []
    const hits: Hit[] = []
    for (const m of this.store.list()) {
      if (m.name.toLowerCase().includes(needle)) hits.push({ room: m.id, roomName: m.name, text: m.name })
      for (const e of this.store.peek(m.id)) {
        const text = e.kind === 'you' || e.kind === 'say' ? e.text : e.kind === 'hands' ? `${e.ask} ${e.answer}` : e.kind === 'run' ? e.command : ''
        const at = text.toLowerCase().indexOf(needle)
        if (at < 0) continue
        hits.push({ room: m.id, roomName: m.name, event: e.id, text: (at > 40 ? '…' : '') + text.slice(Math.max(0, at - 40), at + 100).replace(/\s+/g, ' ') })
        if (hits.length >= 40) return hits
      }
    }
    return hits
  }
}

function title(text: string) {
  const first = text.split('\n')[0].replace(/^[!@]\S*\s*/, '').replace(/[.?!:;,]+$/, '').trim()
  if (first.length <= 48) return first || 'New room'
  return first.slice(0, 48).replace(/\s+\S*$/, '') + '…'
}
