import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PlanLimits, PlanWindow, Usage } from '../shared/types'
import type { Store } from './store'
import { env, launch, which } from './system'
import { snapshots, tallied, update, used as usedSince, type Tally } from './tally'
import { readAntigravityQuota, readOpenCodeQuota, resolveQuota } from './quota'

// Plan limits as each provider reports them for the login its CLI already has: how much of the
// five hour window and the week is used, and when each resets. Tokens only go to the provider
// that issued them. Providers report percentages, not token totals, so the total per window is
// measured: Lunchbox counts the tokens its own turns use while the percentage climbs.

const HOUR = 3600e3
const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), '.codex')
const grokHome = () => process.env.GROK_HOME ?? join(homedir(), '.grok')
const read = (p: string) => { try { return readFileSync(p, 'utf8') } catch { return '' } }
const json = <T>(p: string): T | null => { try { return JSON.parse(read(p)) as T } catch { return null } }
const sh = (file: string, args: string[]) => new Promise<string>((ok) => execFile(file, args, { timeout: 6000 }, (_e, out) => ok(String(out ?? '').trim())))
const get = async (url: string, headers: Record<string, string>, body?: unknown) => {
  const res = await fetch(url, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw Object.assign(new Error(`${res.status}`), { status: res.status })
  return res.json()
}
const span = (seconds: number) => (seconds >= 6 * 86400 ? 'Week' : seconds >= 86400 ? `${Math.round(seconds / 86400)} days` : `${Math.round(seconds / 3600)} hours`)

async function claude(): Promise<PlanLimits> {
  let raw = ''
  if (process.platform === 'darwin') raw = await sh('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])
  if (!raw) raw = read(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), '.credentials.json'))
  const auth = (() => { try { return JSON.parse(raw).claudeAiOauth } catch { return null } })()
  if (!auth?.accessToken) return { agent: 'claude', windows: [], at: Date.now(), error: 'Not signed in to a Claude plan' }
  const tier = String(auth.rateLimitTier ?? '')
  const plan = /max_20x/.test(tier) ? 'Max 20x' : /max_5x/.test(tier) ? 'Max 5x' : auth.subscriptionType ? String(auth.subscriptionType).replace(/^\w/, (c: string) => c.toUpperCase()) : undefined
  try {
    const u = await get('https://api.anthropic.com/api/oauth/usage', { authorization: `Bearer ${auth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': 'lunchbox' })
    const windows: PlanWindow[] = []
    const add = (id: string, label: string, w?: { utilization?: number; resets_at?: string } | null) => {
      if (w && typeof w.utilization === 'number') windows.push({ id, label, used: w.utilization / 100, resets: w.resets_at ? Date.parse(w.resets_at) : undefined })
    }
    add('5h', '5 hours', u.five_hour)
    add('week', 'Week', u.seven_day)
    add('week-opus', 'Week, Opus', u.seven_day_opus)
    add('week-sonnet', 'Week, Sonnet', u.seven_day_sonnet)
    return { agent: 'claude', plan, windows, at: Date.now() }
  } catch (e) {
    const status = (e as { status?: number }).status
    return { agent: 'claude', plan, windows: [], at: Date.now(), error: status === 401 ? 'The login expired. It renews the next time Claude Code runs.' : status === 429 ? 'Anthropic asked to wait before reading usage again' : 'Could not reach Anthropic' }
  }
}

async function codex(): Promise<PlanLimits> {
  const auth = json<{ tokens?: { access_token?: string; account_id?: string } }>(join(codexHome(), 'auth.json'))
  const token = auth?.tokens?.access_token
  if (!token) return { agent: 'codex', windows: [], at: Date.now(), error: 'Signed in with an API key, which is billed per token and has no plan window' }
  const windows = (r: { primary_window?: Raw; secondary_window?: Raw } | undefined): PlanWindow[] =>
    [r?.primary_window, r?.secondary_window].filter((w): w is Raw => !!w).map((w) => ({
      id: w.limit_window_seconds >= 6 * 86400 ? 'week' : '5h', label: span(w.limit_window_seconds), used: w.used_percent / 100, resets: w.reset_at * 1000,
    }))
  type Raw = { used_percent: number; limit_window_seconds: number; reset_at: number }
  try {
    const u = await get('https://chatgpt.com/backend-api/wham/usage', { authorization: `Bearer ${token}`, 'chatgpt-account-id': auth?.tokens?.account_id ?? '', 'user-agent': 'codex_cli_rs' })
    return { agent: 'codex', plan: u.plan_type ? String(u.plan_type).replace(/^\w/, (c: string) => c.toUpperCase()) : undefined, windows: windows(u.rate_limit), at: Date.now(), reached: !!u.rate_limit?.limit_reached }
  } catch {
    return fromRollouts()
  }
}

// Codex writes its limits into every session log, so the last run is the fallback when the
// usage endpoint cannot be reached.
function fromRollouts(): PlanLimits {
  const root = join(codexHome(), 'sessions')
  const files: { path: string; at: number }[] = []
  const walk = (dir: string, depth: number) => {
    for (const name of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
      const p = join(dir, name)
      if (depth < 3) walk(p, depth + 1)
      else if (name.endsWith('.jsonl')) files.push({ path: p, at: statSync(p).mtimeMs })
    }
  }
  walk(root, 0)
  for (const f of files.sort((a, b) => b.at - a.at).slice(0, 20)) {
    const line = read(f.path).split('\n').reverse().find((l) => l.includes('"rate_limits"'))
    if (!line) continue
    const r = (() => { try { return JSON.parse(line).payload?.rate_limits } catch { return null } })()
    if (!r) continue
    const w = (x: { used_percent: number; window_minutes: number; resets_at: number } | undefined, id: string): PlanWindow | null =>
      x ? { id, label: span(x.window_minutes * 60), used: x.used_percent / 100, resets: x.resets_at * 1000 } : null
    return {
      agent: 'codex', plan: r.plan_type ? String(r.plan_type).replace(/^\w/, (c: string) => c.toUpperCase()) : undefined,
      windows: [w(r.primary, '5h'), w(r.secondary, 'week')].filter((x): x is PlanWindow => !!x), at: f.at, stale: true,
    }
  }
  return { agent: 'codex', windows: [], at: Date.now(), error: 'Could not reach OpenAI' }
}

// Google publishes Gemini CLI's quota as requests a day: 1,000 with a personal Google login,
// 250 on a free API key. Gemini CLI logs every model reply, so today's count is read from there.
// The day turns over at midnight Pacific time.
async function gemini(): Promise<PlanLimits> {
  const settings = json<{ security?: { auth?: { selectedType?: string } }; selectedAuthType?: string }>(join(homedir(), '.gemini', 'settings.json'))
  const mode = settings?.security?.auth?.selectedType ?? settings?.selectedAuthType ?? ''
  const limit = mode === 'oauth-personal' ? 1000 : mode === 'gemini-api-key' ? 250 : 0
  if (!limit) return { agent: 'gemini', windows: [], at: Date.now(), error: 'Signed in a way Google does not publish a limit for' }
  const start = pacificMidnight()
  const n = geminiRequests(start)
  return {
    agent: 'gemini', plan: mode === 'oauth-personal' ? 'Google account' : 'Free API key', at: Date.now(),
    windows: [{ id: 'day', label: 'Day', used: Math.min(1, n / limit), resets: start + 86400e3, total: limit, unit: 'requests' }],
  }
}

function pacificMidnight() {
  const now = new Date()
  const la = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))
  const midnight = new Date(la)
  midnight.setHours(0, 0, 0, 0)
  return now.getTime() - (la.getTime() - midnight.getTime())
}

function geminiRequests(since: number) {
  const root = join(homedir(), '.gemini', 'tmp')
  const seen = new Set<string>()
  for (const project of (() => { try { return readdirSync(root) } catch { return [] } })()) {
    const dir = join(root, project, 'chats')
    for (const name of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
      const path = join(dir, name)
      try { if (statSync(path).mtimeMs < since) continue } catch { continue }
      for (const m of read(path).matchAll(/"id":"([0-9a-f]{16,})","timestamp":"([^"]+)","type":"gemini"/g)) {
        if (Date.parse(m[2]) >= since) seen.add(m[1])
      }
    }
  }
  return seen.size
}

// Grok Build bills from one weekly credit pool shared with Grok's other products. Its login
// renews itself whenever Grok runs; `grok models` is the cheapest run, it uses no credits.
async function grok(): Promise<PlanLimits> {
  const path = join(grokHome(), 'auth.json')
  const entry = () => Object.values(json<Record<string, { key?: string; expires_at?: string }>>(path) ?? {})[0]
  let auth = entry()
  if (!auth?.key) return { agent: 'grok', windows: [], at: Date.now(), error: 'Not signed in to Grok' }
  if (!auth.expires_at || Date.parse(auth.expires_at) < Date.now() + 60e3) {
    const bin = await which('grok')
    // launch, not execFile: on Windows an npm installed CLI is a .cmd that only cmd.exe can start.
    if (bin) await new Promise((ok) => {
      const child = launch(bin, ['models'], { env: { ...process.env, ...envCache }, stdio: 'ignore' })
      const timer = setTimeout(() => { child.kill(); ok(null) }, 20000)
      child.on('exit', () => { clearTimeout(timer); ok(null) })
      child.on('error', () => { clearTimeout(timer); ok(null) })
    })
    auth = entry()
  }
  try {
    const b = await get('https://cli-chat-proxy.grok.com/v1/billing?format=credits', { authorization: `Bearer ${auth?.key}`, 'x-grok-client-version': json<{ version?: string }>(join(grokHome(), 'version.json'))?.version ?? '1.0.0', 'user-agent': 'grok-shell' })
    const c = b.config ?? {}
    const build = (c.productUsage ?? []).find((p: { product?: string }) => p.product === 'GrokBuild')
    const period = c.currentPeriod ?? {}
    const label = String(period.type ?? '').includes('MONTH') ? 'Month' : 'Week'
    return {
      agent: 'grok', at: Date.now(),
      windows: [{ id: label.toLowerCase(), label, used: (c.creditUsagePercent ?? 0) / 100, resets: period.end ? Date.parse(period.end) : undefined, share: build ? build.usagePercent / 100 : undefined, start: period.start ? Date.parse(period.start) : undefined }],
    }
  } catch (e) {
    return { agent: 'grok', windows: [], at: Date.now(), error: (e as { status?: number }).status === 401 ? 'Sign in to Grok again with grok login' : 'Could not reach xAI' }
  }
}
let envCache: Record<string, string | undefined> = {}
env().then((e) => { envCache = e })

const READERS: Record<string, () => Promise<PlanLimits>> = { claude, codex, gemini, grok, antigravity: readAntigravityQuota, opencode: readOpenCodeQuota }

const DAY = 86400e3
const LENGTH: Record<string, number> = { '5h': 5 * HOUR, day: DAY, week: 7 * DAY, month: 30 * DAY }

// Plans are spent in cost, not raw tokens: Claude in dollars at list price, Codex in credits at
// OpenAI's published rates, Grok in the exact cost it logs per turn. A window's size is the cost
// spent between two readings divided by how far the provider's percentage moved, measured per
// window. Use of the same plan elsewhere (another computer, the web app) moves the percentage
// with no cost in this computer's logs, so it can only make a window look smaller. The estimate
// shown is therefore the upper part of the last month's measurements, not their average.
export type Reading = { at: number; pct: number; units: number; start: number }

export function windowSize(readings: Reading[], minMove: number) {
  const byWindow = new Map<number, Reading[]>()
  for (const r of readings) (byWindow.get(r.start) ?? byWindow.set(r.start, []).get(r.start)!).push(r)
  const sizes: number[] = []
  for (const rs of byWindow.values()) {
    rs.sort((a, b) => a.at - b.at)
    const first = rs[0], last = rs[rs.length - 1]
    const candidates = [
      last.pct - first.pct >= minMove ? ((last.units - first.units) / (last.pct - first.pct)) * 100 : 0,
      last.pct >= minMove ? (last.units / last.pct) * 100 : 0,
    ].filter((x) => x > 0 && Number.isFinite(x))
    if (candidates.length) sizes.push(Math.max(...candidates))
  }
  if (!sizes.length) return undefined
  sizes.sort((a, b) => a - b)
  return sizes[Math.floor(0.8 * (sizes.length - 1))]
}

// windowSize only compares the first and last reading of each window, so those are all that is kept.
export function keepReading(list: Reading[], r: Reading, now = Date.now()) {
  const ends = new Map<number, [Reading, Reading]>()
  for (const x of [...list, r]) {
    if (now - x.at >= 30 * DAY) continue
    const e = ends.get(x.start)
    if (!e) ends.set(x.start, [x, x])
    else ends.set(x.start, [x.at < e[0].at ? x : e[0], x.at >= e[1].at ? x : e[1]])
  }
  return [...ends.values()].flatMap(([a, b]) => (a === b ? [a] : [a, b])).sort((a, b) => a.at - b.at)
}

// A window for one model only (Week, Opus) has an id like week-opus. Claude's logs are tallied
// for all models together, so such a window can neither be sized from them nor take the whole
// agent out: it only stops the agent when that model is the one it runs.
const modelOf = (w: PlanWindow) => /^week-(opus|sonnet)$/.exec(w.id)?.[1]

export function fullWindows(l: PlanLimits, model = '', now = Date.now()) {
  return l.windows.filter((w) => {
    const only = modelOf(w)
    if (w.providerIds && !w.providerIds.includes(model.split('/')[0])) return false
    // Adapted from T3's exhaustedUsageWindow: Antigravity's two model families have separate pools.
    if (l.agent === 'antigravity') {
      const pool = w.id.match(/^(gemini|3p)-/)?.[1]
      const family = model.match(/^(gemini|claude|gpt)-/)?.[1]
      if (pool && family && (pool === 'gemini') !== (family === 'gemini')) return false
    }
    return (!only || model.toLowerCase().includes(only)) && w.used >= 1 && (!w.resets || w.resets > now)
  })
}

// When no window has moved far enough yet, the current one still gives a first, rougher size.
export function roughSize(units: number, pct: number) {
  return pct > 0 && units > 0 ? (units / pct) * 100 : undefined
}

// Grok rewrites a small usage file per session rather than appending, so it is summed directly.
// It logs the exact cost of every turn in ticks, ten billion to the dollar.
function grokUsage(from: number, to = Date.now()) {
  const root = join(grokHome(), 'sessions')
  const out = { units: 0, fresh: 0 }
  const walk = (dir: string, depth: number) => {
    for (const name of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
      const p = join(dir, name)
      if (depth < 2) { walk(p, depth + 1); continue }
      if (name !== 'usage.json') continue
      try { if (statSync(p).mtimeMs < from) continue } catch { continue }
      for (const t of json<{ turns?: { endedAt?: string; inputTokens?: number; cachedReadTokens?: number; outputTokens?: number; costUsdTicks?: number }[] }>(p)?.turns ?? []) {
        const at = t.endedAt ? Date.parse(t.endedAt) : 0
        if (at < from || at > to) continue
        out.units += (t.costUsdTicks ?? 0) / 1e10
        out.fresh += Math.max(0, (t.inputTokens ?? 0) - (t.cachedReadTokens ?? 0)) + (t.outputTokens ?? 0)
      }
    }
  }
  walk(root, 0)
  return out
}

export class Limits {
  private now: Record<string, PlanLimits> = {}
  private timer: NodeJS.Timeout | null = null
  private soon = new Map<string, NodeJS.Timeout>()
  private tallies: Record<string, Tally> = {}
  private busy = false
  private saved = 0

  constructor(private store: Store, private emit: (l: Record<string, PlanLimits>) => void, private present: () => string[]) {
    // Tallies from before cost was counted are read again from the start.
    for (const id of ['claude', 'codex']) {
      const t = json<Tally & { v?: number }>(join(store.dir, `tally-${id}.json`))
      this.tallies[id] = t?.v === 2 ? t : { v: 2, files: {} }
    }
  }

  start() {
    this.poll()
    // Often enough to catch the moment a percentage ticks up, which is where readings are sharpest.
    this.timer = setInterval(() => this.poll(), 90e3)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    for (const timer of this.soon.values()) clearTimeout(timer)
    this.soon.clear()
    this.store.saveState()
  }

  get() { return this.now }

  async poll(only?: string) {
    // Test runs use stand-in agents and must never read, or be gated by, the real plans on this computer.
    if (this.store.settings.planLimits === false || process.env.LB_PLAN_LIMITS === 'off' || this.busy) return
    this.busy = true
    try {
      const ids = (only ? [only] : this.present()).filter((id) => READERS[id])
      let gated = false
      await Promise.all(ids.map(async (id) => {
        let l = await READERS[id]().catch(() => null)
        if (!l) return
        // A refused or failed read keeps the last good numbers for half an hour, marked with their time.
        l = resolveQuota(this.now[id], l)
        // Sizing a window writes a file; a full disk must not cost every agent its reading.
        if (!l.stale && !l.error) await this.measure(id, l).catch(() => {})
        this.now[id] = l
        if (this.gate(id, l)) gated = true
      }))
      // A change to who is out is saved at once; new readings can wait, losing a few costs little.
      if (gated || Date.now() - this.saved > 15 * 60e3) {
        this.store.saveState()
        this.saved = Date.now()
      }
      this.emit(this.now)
    } finally {
      this.busy = false
    }
  }

  private async measure(id: string, l: PlanLimits) {
    const timed = l.windows.filter((w) => w.unit !== 'requests' && !modelOf(w))
    if (!timed.length) return
    const from = (w: PlanWindow) => w.start ?? (w.resets ? w.resets - (LENGTH[w.id] ?? 7 * DAY) : Date.now() - (LENGTH[w.id] ?? 7 * DAY))
    const tally = this.tallies[id]
    if (tallied(id)) {
      await update(id, tally, Math.min(Date.now() - 30 * DAY, ...timed.map(from)))
      writeFileSync(join(this.store.dir, `tally-${id}.json`), JSON.stringify(tally))
    }
    const spent = (start: number, to = Date.now()) => (id === 'grok' ? grokUsage(start, to) : tallied(id) ? usedSince(tally, start, to) : { units: 0, fresh: 0 })
    const keep = (key: string, r: Reading) => {
      this.store.calib[key] = keepReading((this.store.calib[key] ?? []).filter((x) => 'start' in x) as Reading[], r)
    }
    // Codex logs the plan's own percentage with every call, so its past windows are readings too.
    if (tallied(id)) for (const s of snapshots(tally)) keep(`${id}:${s.id}`, { at: s.at, pct: s.used * 100, units: spent(s.start, s.at).units, start: s.start })
    const week = spent(Date.now() - 7 * DAY)
    const perUnit = week.units > 0 ? week.fresh / week.units : 0
    for (const w of timed) {
      const key = `${id}:${w.id}`
      const pct = (w.share ?? w.used) * 100
      const now = spent(from(w))
      keep(key, { at: Date.now(), pct, units: now.units, start: from(w) })
      const units = windowSize(this.store.calib[key] as Reading[], w.id === '5h' ? 8 : 4) ?? roughSize(now.units, pct)
      w.allowance = units
      w.currency = id === 'codex' ? 'credits' : 'usd'
      w.total = units && perUnit ? Math.round(units * perUnit) : undefined
      w.unit = 'tokens'
    }
  }

  // After an agent's turn the provider's numbers have moved; look again shortly.
  turned(agent: string, _u: Usage) {
    if (!READERS[agent]) return
    clearTimeout(this.soon.get(agent))
    this.soon.set(agent, setTimeout(() => this.poll(agent), 4000))
  }

  // A full window takes the agent out of rotation until it resets, the same way a hit limit does.
  // Returns whether that changed.
  private gate(id: string, l: PlanLimits) {
    if (l.stale || l.error) return false
    const full = fullWindows(l, this.store.settings.models[id])
    const spent = this.store.spent[id]
    if (full.length || l.reached) {
      const until = full.length && full.every((w) => w.resets) ? Math.max(...full.map((w) => w.resets!)) : Date.now() + HOUR
      this.store.spent[id] = { until, reason: 'plan limit reached' }
      return spent?.until !== until || spent.reason !== 'plan limit reached'
    }
    if (spent?.reason === 'plan limit reached' && l.windows.length && !l.error) {
      delete this.store.spent[id]
      return true
    }
    return false
  }
}
