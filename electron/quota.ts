// Adapted from T3 Code's provider-core/usageLimits, provider-opencode/usageLimits and
// server/provider/antigravityUsageLimits, MIT, Copyright (c) 2026 T3 Tools Inc.
// Source revision and adaptation notes: docs/providers.md. License: licenses/t3code.txt.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { PlanLimits, PlanWindow } from '../shared/types'
import { capture, env, which } from './system'

export const clampPercent = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0
const percent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? clampPercent(value) / 100 : undefined
const reset = (value: unknown) => typeof value === 'string' && Date.parse(value) > 0 ? Date.parse(value) : undefined

// A failed probe keeps the last good snapshot, with its original timestamp, for a bounded time.
// This follows T3's resolveUsageLimitsAfterProbe; stale data never pretends to be a new reading.
export function resolveQuota(previous: PlanLimits | undefined, probed: PlanLimits, now = Date.now()): PlanLimits {
  if (!probed.windows.length && previous?.windows.length && now - previous.at < 30 * 60_000) return { ...previous, stale: true, error: probed.error }
  return probed
}

export function openCodeQuota(body: unknown, agent = 'opencode'): PlanLimits {
  const windows: PlanWindow[] = []
  const usage = (body as { usage?: Record<string, { percent?: unknown; resetsAt?: unknown }> })?.usage
  for (const [key, id, label] of [['rolling', '5h', 'Go · Session'], ['weekly', 'week', 'Go · Weekly'], ['monthly', 'month', 'Go · Monthly']]) {
    const raw = usage?.[key], used = percent(raw?.percent), resets = reset(raw?.resetsAt)
    if (used !== undefined && resets) windows.push({ id: `go_${id}`, label, used, resets, providerIds: ['opencode-go'] })
  }
  return { agent, windows, at: Date.now(), ...(!windows.length ? { error: 'OpenCode Go did not return usable quota information' } : {}) }
}

async function storedOpenCodeKey(databasePath: string, integration: string): Promise<string | undefined> {
  // OpenCode 2 stores active Console credentials in SQLite. Read-only, with the same origin
  // check as T3: a self-hosted credential must never go to OpenCode's public usage endpoint.
  try {
    if (!existsSync(databasePath)) return undefined
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(databasePath, { readOnly: true })
    try {
      database.exec('PRAGMA busy_timeout = 100')
      const row = database.prepare('SELECT value FROM credential WHERE integration_id = ? AND active IS NOT 0 ORDER BY active DESC, time_created DESC, id DESC LIMIT 1').get(integration)
      const stored = typeof row?.value === 'string' ? JSON.parse(row.value) : null
      if (stored?.type !== 'key' || typeof stored.key !== 'string') return undefined
      if (typeof stored.metadata?.server === 'string') {
        const url = new URL(stored.metadata.server)
        if (`${url.origin}${url.pathname.replace(/\/+$/, '')}` !== 'https://opencode.ai/console') return undefined
      }
      return stored.key.trim() || undefined
    } finally { database.close() }
  } catch { return undefined }
}

export async function readOpenCodeQuota(agent = 'opencode'): Promise<PlanLimits> {
  const unavailable = (error: string): PlanLimits => ({ agent, at: Date.now(), windows: [], error })
  try {
    const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
    let contents = process.env.OPENCODE_AUTH_CONTENT
    if (!contents) try { contents = readFileSync(join(dataHome, 'opencode', 'auth.json'), 'utf8') } catch { contents = '{}' }
    const auth = JSON.parse(contents)
    const api = auth['opencode-go']
    const goKey = api?.type === 'api' && typeof api.key === 'string' ? api.key : process.env.OPENCODE_API_KEY
    const databaseFile = process.env.OPENCODE_DB ?? 'opencode.db'
    const databasePath = resolve(dataHome, 'opencode', databaseFile)
    const stored = process.env.OPENCODE_AUTH_CONTENT || databaseFile === ':memory:' ? [] : await Promise.all(['opencode', 'opencode-go'].map((id) => storedOpenCodeKey(databasePath, id)))
    const keys = [...new Set([...stored, goKey].filter((key): key is string => typeof key === 'string' && !!key.trim()))]
    if (!keys.length) return unavailable('OpenCode Go limits require an active subscription key')
    for (const key of keys) {
      const response = await fetch('https://opencode.ai/zen/go/v1/usage', { headers: { authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (response.status === 401 || response.status === 403) continue
      if (!response.ok) return unavailable('Could not read OpenCode Go limits')
      return openCodeQuota(await response.json(), agent)
    }
    return unavailable('OpenCode Go is not enabled for this account')
  } catch { return unavailable('Could not read OpenCode Go limits') }
}

const shortAntigravityGroup = (name: unknown) =>
  String(name || 'Antigravity')
    .trim()
    .replace(/\s+models$/i, '')
    .replace(/\s+and\s+/i, ' & ')

export function antigravityQuota(stdout: string, agent = 'antigravity'): PlanLimits {
  const windows: PlanWindow[] = []
  try {
    const output = JSON.parse(stdout.trim())
    if (output.status !== 'SUCCESS' || output.command?.name !== 'usage' || !Array.isArray(output.command?.data?.groups)) throw new Error('Not usage output')
    for (const group of output.command.data.groups) for (const bucket of group.buckets ?? []) {
      if (typeof bucket.id !== 'string' || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue
      const label = bucket.window === '5h' ? '5h' : bucket.window === 'weekly' ? 'Week' : String(bucket.name || 'Quota')
      windows.push({ id: bucket.id, label: `${shortAntigravityGroup(group.name)} · ${label}`, used: clampPercent((1 - bucket.remaining_fraction) * 100) / 100, resets: reset(bucket.reset_time) })
    }
  } catch {}
  return { agent, at: Date.now(), windows, ...(!windows.length ? { error: 'Antigravity did not return usable quota information' } : {}) }
}

export async function readAntigravityQuota(): Promise<PlanLimits> {
  const executable = await which('agy')
  if (!executable) return { agent: 'antigravity', at: Date.now(), windows: [], error: 'Antigravity is not installed' }
  // agy reads its own credentials; no token is copied into app settings or sent elsewhere.
  return antigravityQuota(await capture(executable, ['usage', '--json'], 15000, await env()))
}
