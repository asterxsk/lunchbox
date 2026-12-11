import { createInterface } from 'node:readline'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Access, AgentInfo, Act, Connector, Meter, Usage } from '../../shared/types'
import { capture, env, launch, probe, runnable, stop, version, which } from '../system'
import { antigravity, claudeLike, codex, gemini, limitOf, reason, textOut, type Turn, type Update } from './parse'
import { chat, listModels, parseHeaders, PROVIDERS } from './http'
import type { Bench } from './bench'
import { logoOf } from '../../shared/logos'
import { localSetup } from '../local'
import { HOOK_TIMEOUT } from '../hands'
import { acpModels, runAcp } from '../acp/client'

export type Input = {
  permission?: (title: string) => Promise<boolean>
  prompt: string
  system: string
  // For HTTP agents: the conversation as cacheable blocks, with prompt then holding only the rest.
  history?: string[]
  cacheKey?: string
  cwd: string
  access: Access
  model?: string
  session?: string
  // What that session had reported in total before this turn.
  meter?: Meter
  allow?: string[]
  hands?: string
  // Where the agent sends each tool call before it runs, and the folder long outputs are kept in.
  hook?: string
  outputs?: string
  // The hook answers for every tool, not only commands.
  guarded?: boolean
  effort?: string
  // Start with the room's tools only, without the MCP servers set up outside Lunchbox.
  lean?: boolean
  // Answer from a copy of the session that is thrown away, leaving the session as it was.
  fork?: boolean
  // Ask for what this turn caches to be kept five minutes instead of Claude Code's own choice.
  short?: boolean
  fresh?: boolean
  // For HTTP agents: the room's folder and its rules, which the model works in through tools.
  bench?: Bench
  // Hands over a message the person sent while this turn runs, once, between the agent's steps.
  inbox?: () => string | null
  // Local models: free the model from memory when it has answered.
  unload?: boolean
  // The room lends the Lunchbox browser, so other browsers the agent could start are kept from it.
  ownBrowser?: boolean
  // The person's limits, when they set any.
  limits?: import('../../shared/types').Limits
  // For the agent's own shell: extra variables, and a folder that goes first on its PATH.
  env?: Record<string, string>
  front?: string
}

export type Result = {
  text: string
  acts: Act[]
  usage: Usage
  meter?: Meter
  session?: string
  model?: string
  first?: { read: number; written: number }
  last?: { read: number; written: number }
  quick?: number
  error?: string
  limit?: { until: number }
  denied: string[]
  ms: number
}

export type Running = { done: Promise<Result>; stop(): void }

type Spec = {
  args: string[]
  stdin?: string
  file?: string
  env?: Record<string, string>
  extra?: { path: string; text: string }[]
  parser: { turn: Turn; line: (o: any) => Update | null; raw?: (s: string) => Update | null }
}

type Def = Omit<AgentInfo, 'found' | 'ready' | 'version' | 'note' | 'models' | 'model'> & { spawn?: (i: Input, file: string) => Spec; key?: string; provider?: string; acp?: Connector }

// The provider an HTTP agent talks to: its own local server, or the key it is billed to.
export const providerOf = (d: Def) => d.provider ?? d.key!

// A resumed session already has the protocol; it is sent again only when it changed.
const prompt = (i: Input) => (i.fresh === false ? i.prompt : `${i.system}\n\n${i.prompt}`)

// The MCP servers the person set up in Claude Code, for this folder and everywhere, as the names
// its permission rules use. Browsers are left out when the room lends its own.
export function claudeServers(cwd: string, ownBrowser = false): string[] {
  const names = new Set<string>()
  const add = (o: unknown) => { if (o && typeof o === 'object') for (const k of Object.keys(o)) if (/^[\w.-]+$/.test(k)) names.add(k) }
  try {
    const config = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8'))
    add(config.mcpServers)
    add(config.projects?.[cwd]?.mcpServers)
  } catch {}
  try { add(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8')).mcpServers) } catch {}
  names.delete('lunchbox')
  return [...names].map((n) => `mcp__${n}`).filter((n) => !(ownBrowser && OTHER_BROWSERS.includes(n)))
}

// Browser MCP servers people often have set up in Claude Code. Inside a room the Lunchbox browser
// does their job where the person can see it, so a turn that has it gets none of these.
const OTHER_BROWSERS = ['mcp__playwright', 'mcp__puppeteer', 'mcp__chrome-devtools', 'mcp__claude-in-chrome', 'mcp__browsermcp', 'mcp__browser-use', 'mcp__browserbase']

// Calls to a crewmate can take minutes, far past the CLIs' default tool timeouts.
const HANDS_TIMEOUT = 15 * 60

// The hands URL carries a per-turn token, so it goes in a private file rather than the command
// line, where any other program on the computer could read it.
function claudeHands(i: Input, file: string): Pick<Spec, 'extra'> & { args: string[] } {
  if (!i.hands) return { args: [] }
  const path = file.replace(/\.txt$/, '.mcp.json')
  return { args: ['--mcp-config', path], extra: [{ path, text: JSON.stringify({ mcpServers: { lunchbox: { type: 'http', url: i.hands } } }) }] }
}

// Claude Code calls this address before each command, so the room can shorten what it prints.
function claudeHook(i: Input, file: string): Pick<Spec, 'extra'> & { args: string[] } {
  const dirs = i.outputs ? ['--add-dir', i.outputs] : []
  if (!i.hook) return { args: dirs }
  const path = file.replace(/\.txt$/, '.settings.json')
  const settings = { hooks: {
    PreToolUse: [{ matcher: i.guarded ? '*' : 'Bash|PowerShell', hooks: [{ type: 'http', url: i.hook, timeout: HOOK_TIMEOUT }] }],
    // After each step, so a message sent mid-turn reaches the agent without stopping it.
    ...(i.inbox ? { PostToolUse: [{ matcher: '*', hooks: [{ type: 'http', url: i.hook, timeout: 10 }] }] } : {}),
  } }
  return { args: ['--settings', path, ...dirs], extra: [{ path, text: JSON.stringify(settings) }] }
}

// Codex takes servers on the command line only, so the token travels in the environment, which
// other accounts on the computer cannot read, and the URL on the command line carries none.
const HANDS_ENV = 'LUNCHBOX_HANDS_TOKEN'
const codexHands = (i: Input) =>
  i.hands
    ? [
        '-c', `mcp_servers.lunchbox.url=${JSON.stringify(i.hands.replace(/\/[\w-]+$/, ''))}`,
        '-c', `mcp_servers.lunchbox.bearer_token_env_var="${HANDS_ENV}"`,
        '-c', `mcp_servers.lunchbox.tool_timeout_sec=${HANDS_TIMEOUT}`,
        '-c', 'mcp_servers.lunchbox.default_tools_approval_mode="approve"',
      ]
    : []

function geminiHands(i: Input, file: string): Pick<Spec, 'env' | 'extra'> {
  if (!i.hands) return {}
  const path = file.replace(/\.txt$/, '.gemini.json')
  const settings = { mcpServers: { lunchbox: { httpUrl: i.hands, timeout: HANDS_TIMEOUT * 1000, trust: true } } }
  return { env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: path }, extra: [{ path, text: JSON.stringify(settings) }] }
}

export const CATALOG: Def[] = [
  {
    id: 'opencode', name: 'OpenCode', short: 'OpenCode', maker: 'OpenCode', via: 'cli', bin: 'opencode', tools: true, mark: 'opencode',
    good: 'Open models and provider choice through ACP', alphabet: '.:+*#',
    acp: { id: 'opencode', name: 'OpenCode', kind: 'acp', command: 'opencode', args: 'acp' },
  },
  {
    id: 'claude', name: 'Claude Code', short: 'Claude', maker: 'Anthropic', via: 'cli', bin: 'claude', tools: true, mark: 'claude',
    good: 'Design, careful edits, long reasoning', alphabet: '.:-=+*#%@',
    spawn: (i, file) => {
      // Auto lets Claude Code work as it would in a terminal: commands (checked by the room's mode
      // first), the web, its skills and the MCP servers the person set up for it. A tool missing
      // here is refused without a word, since a run without a terminal cannot ask.
      const auto = i.access === 'workspace' ? ['Bash', 'WebSearch', 'WebFetch', 'Skill', 'TodoWrite', 'NotebookEdit', ...claudeServers(i.cwd, i.ownBrowser)] : []
      const allowed = ['Task', 'Agent', ...auto, ...(i.hands ? ['mcp__lunchbox'] : []), ...(i.allow ?? [])]
      const hands = claudeHands(i, file)
      const hook = claudeHook(i, file)
      return {
        extra: [...(hands.extra ?? []), ...(hook.extra ?? [])],
        args: [
          '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          ...{ plan: ['--permission-mode', 'plan'], ask: ['--permission-mode', 'default'], workspace: ['--permission-mode', 'acceptEdits'], full: ['--dangerously-skip-permissions'] }[i.access],
          ...(allowed.length && i.access !== 'full' ? ['--allowedTools', allowed.join(',')] : []),
          ...hands.args,
          ...hook.args,
          ...(i.lean ? ['--strict-mcp-config'] : []),
          ...(i.ownBrowser ? ['--disallowedTools', OTHER_BROWSERS.join(',')] : []),
          ...(i.effort ? ['--effort', i.effort] : []),
          ...(i.model ? ['--model', i.model] : []),
          ...(i.session ? ['--resume', i.session] : []),
          ...(i.session && i.fork ? ['--fork-session', '--no-session-persistence'] : []),
        ],
        env: { ...(i.hands ? { MCP_TOOL_TIMEOUT: String(HANDS_TIMEOUT * 1000) } : {}), ...(i.short ? { FORCE_PROMPT_CACHING_5M: '1' } : {}) },
        stdin: prompt(i),
        parser: claudeLike(i.meter, !!i.session),
      }
    },
  },
  {
    id: 'codex', name: 'Codex', short: 'Codex', maker: 'OpenAI', via: 'cli', bin: 'codex', tools: true, mark: 'codex',
    good: 'Building, running and fixing tests', alphabet: '.-01',
    spawn: (i) => {
      const sandbox = { plan: ['-s', 'read-only'], ask: ['-s', 'read-only'], workspace: ['-s', 'workspace-write'], full: ['--dangerously-bypass-approvals-and-sandbox'] }[i.access]
      const tail = [...codexHands(i), ...(i.effort && codexTakes(i.model, i.effort) ? ['-c', `model_reasoning_effort="${i.effort}"`] : []), ...(i.model ? ['-m', i.model] : [])]
      // `exec resume` takes neither -C nor -s: the folder comes from the working directory and the
      // sandbox from config, or every resumed turn fails and silently starts a new session.
      const resumeSandbox = i.access === 'full' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-c', `sandbox_mode="${i.access === 'workspace' ? 'workspace-write' : 'read-only'}"`]
      return {
        args: i.session
          ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...resumeSandbox, ...tail, i.session, '-']
          : ['exec', '--json', '--skip-git-repo-check', '-C', i.cwd, ...sandbox, ...tail, '-'],
        env: i.hands ? { [HANDS_ENV]: i.hands.split('/').pop()! } : undefined,
        stdin: prompt(i),
        parser: codex(i.model, i.meter, !!i.session),
      }
    },
  },
  {
    id: 'grok', name: 'Grok Build', short: 'Grok', maker: 'xAI', via: 'cli', bin: 'grok', tools: true, mark: 'grok',
    good: 'Live X and web search, fast answers', alphabet: '.:/\\|X#',
    spawn: (i, file) => ({
      args: [
        '--prompt-file', file, '--output-format', 'streaming-messages-json',
        ...{ plan: ['--permission-mode', 'plan'], ask: ['--permission-mode', 'default'], workspace: ['--permission-mode', 'acceptEdits'], full: ['--always-approve'] }[i.access],
        ...(i.model ? ['-m', i.model] : []),
        ...(i.session ? ['-r', i.session] : []),
      ],
      file: prompt(i),
      parser: claudeLike(i.meter, !!i.session),
    }),
  },
  {
    id: 'antigravity', name: 'Antigravity', short: 'Antigravity', maker: 'Google', via: 'cli', bin: 'agy', tools: true, mark: 'gemini',
    good: 'Long files, review, second opinions', alphabet: '.,oO0@',
    // Headless, a permission it would ask for is refused, so Ask runs as Plan: it reads and
    // proposes, and nothing changes. Auto is agy's own auto mode, which agy -p uses wherever the
    // account has it: edits in the folder, commands in its sandbox (the folder, temp and build
    // caches writable, no network, ~/.ssh and .env blocked) and its own check on anything that
    // has to leave it. Passing no mode keeps that, and falls back to agy's default elsewhere.
    spawn: (i) => ({
      args: [
        '--print=', '--input-format', 'stream-json', '--output-format', 'stream-json',
        ...{ plan: ['--mode', 'plan'], ask: i.allow?.length ? ['--mode', 'accept-edits'] : ['--mode', 'plan'], workspace: [], full: ['--dangerously-skip-permissions'] }[i.access],
        ...agyChoice(i.model, i.effort),
        ...(i.session ? ['--conversation', i.session] : []),
      ],
      // A prompt as an argument would not fit a whole room on Windows; on stdin it is one message.
      stdin: JSON.stringify({ event: 'user', message: { content: prompt(i) } }) + '\n',
      parser: antigravity(),
    }),
  },
  {
    id: 'gemini', name: 'Gemini CLI', short: 'Gemini', maker: 'Google', via: 'cli', bin: 'gemini', tools: true, mark: 'gemini',
    good: 'For a Gemini API key or Enterprise sign in; personal accounts use Antigravity', alphabet: '.,oO0@',
    spawn: (i, file) => ({
      args: [
        '-o', 'stream-json', '--skip-trust', '-p', 'Respond to the request above.',
        '--approval-mode', { plan: 'plan', ask: 'default', workspace: 'auto_edit', full: 'yolo' }[i.access],
        ...(i.model ? ['-m', i.model] : []),
      ],
      ...geminiHands(i, file),
      stdin: prompt(i),
      parser: gemini(),
    }),
  },
  { id: 'ollama', name: 'Ollama', short: 'Ollama', maker: 'On this computer', via: 'local', bin: 'ollama', provider: 'ollama', tools: true, mark: 'local', good: 'Private and free, never leaves the machine', alphabet: '.:;il!IH#' },
  { id: 'lmstudio', name: 'LM Studio', short: 'LM Studio', maker: 'On this computer', via: 'local', bin: 'lms', provider: 'lmstudio', tools: true, mark: 'lmstudio', good: 'Any model you load in LM Studio, served locally', alphabet: '.-=≡#' },
  { id: 'llamacpp', name: 'llama.cpp', short: 'llama.cpp', maker: 'On this computer', via: 'local', bin: 'llama-server', provider: 'llamacpp', tools: true, mark: 'llamacpp', good: 'A llama-server on port 8080, or any server that speaks the OpenAI API there', alphabet: '.,:;+*' },
  { id: 'claude-api', name: 'Claude API', short: 'Claude API', maker: 'Anthropic', via: 'api', key: 'anthropic', tools: true, mark: 'claude', good: 'Pay per token, with prompt caching', alphabet: '.:-=+*#%@' },
  { id: 'openai-api', name: 'OpenAI API', short: 'GPT', maker: 'OpenAI', via: 'api', key: 'openai', tools: true, mark: 'openai', good: 'Pay per token', alphabet: '.-01' },
  { id: 'grok-api', name: 'xAI API', short: 'Grok API', maker: 'xAI', via: 'api', key: 'xai', tools: true, mark: 'grok', good: 'Pay per token', alphabet: '.:/\\|X#' },
  { id: 'gemini-api', name: 'Gemini API', short: 'Gemini API', maker: 'Google', via: 'api', key: 'google', tools: true, mark: 'gemini', good: 'Pay per token, generous free tier', alphabet: '.,oO0@' },
  { id: 'openrouter', name: 'OpenRouter', short: 'Router', maker: 'Any model', via: 'api', key: 'openrouter', tools: true, mark: 'openrouter', good: 'Hundreds of models behind one key', alphabet: '.:+*#' },
]

// Connectors the person added, rebuilt whenever settings change.
let custom: Def[] = []

// A command line split like a shell would, keeping quoted parts together.
export function words(s: string) {
  const out: string[] = []
  // Inside double quotes only \" and \\ are escapes, so C:\Program Files\tool.exe survives.
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : (m[2] ?? m[3]))
  return out
}

function fromConnector(c: Connector): Def {
  const base = { id: c.id, name: c.name, short: c.name, maker: 'Your connector', tools: true, mark: logoOf(c), good: c.good || 'Added by you', alphabet: '.:+*#' }
  if (c.kind === 'acp') {
    const [bin = ''] = words(c.command ?? '')
    return { ...base, via: 'cli', bin, acp: c }
  }
  if (c.kind !== 'cli') {
    PROVIDERS[`conn:${c.id}`] = { base: (c.base ?? '').replace(/\/+$/, ''), style: c.kind, prefer: c.model ? new RegExp(`^${c.model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : /./ }
    return { ...base, via: 'api', key: `conn:${c.id}`, provider: `conn:${c.id}` }
  }
  const [bin = '', ...fixed] = words(c.command ?? '')
  return {
    ...base, via: 'cli', bin,
    // {prompt} is the whole request, {file} a temporary file holding it, {model} and {cwd} as named.
    // Without {prompt} or {file} the request goes to the agent on standard input.
    spawn: (i, file) => {
      const full = prompt(i)
      const template = [...fixed, ...words(c.args ?? '')]
      const inline = template.some((a) => a.includes('{prompt}') || a.includes('{file}'))
      // A command line can't carry a whole room on Windows, or a newline through a .cmd shim, so
      // a long or multi-line request goes in the file and the argument points at it.
      const viaFile = template.some((a) => a.includes('{prompt}')) && (full.length > 7000 || (process.platform === 'win32' && /\n/.test(full)))
      const text = viaFile ? `Read the full request in ${file} and do what it asks.` : full
      const model = i.model ?? c.model ?? ''
      const vals: Record<string, string> = { prompt: text, file, model, cwd: i.cwd }
      const args: string[] = []
      for (const [n, a] of template.entries()) {
        // A flag whose value would be an empty {model} goes too, rather than eat the next flag.
        if (a === '{model}' && !model) { if (args.length && /^-/.test(template[n - 1] ?? '')) args.pop(); continue }
        const v = a.replace(/\{(prompt|file|model|cwd)\}/g, (_m, k: string) => vals[k])
        if (v !== '' && !/^-[\w-]+=$/.test(v)) args.push(v)
      }
      return { args, stdin: inline ? '' : full, file: viaFile || template.some((a) => a.includes('{file}')) ? full : undefined, parser: c.output === 'stream-json' ? claudeLike() : textOut() }
    },
  }
}

// A connector's extra headers live in the keychain beside its key, since they often hold one.
function wear(d: Def, keys: Record<string, string>) {
  if (!d.key?.startsWith('conn:') || !PROVIDERS[d.key]) return
  PROVIDERS[d.key].extra = parseHeaders(keys[`${d.key}:headers`])
}

const connModels = new Map<string, string>()

export function useConnectors(list: Connector[] = []) {
  for (const k of Object.keys(PROVIDERS)) if (k.startsWith('conn:')) delete PROVIDERS[k]
  connModels.clear()
  for (const c of list) if (c.kind !== 'cli' && c.model?.trim()) connModels.set(c.id, c.model.trim())
  custom = list.filter((c) => c.id && c.name).map(fromConnector)
}

const all = () => [...CATALOG, ...custom]

export const def = (id: string) => all().find((d) => d.id === id)

async function locate(bin: string) {
  const path = bin.replace(/^~(?=[\\/]|$)/, homedir())
  if (isAbsolute(path)) return runnable(path) ? path : ''
  // The app's own working folder means nothing to the person, so ./tools/agent starts from home.
  if (/[\\/]/.test(path)) return runnable(resolve(homedir(), path)) ? resolve(homedir(), path) : ''
  return /^[\w.@+-]+$/.test(path) ? which(path) : ''
}

const paths = new Map<string, string>()

export async function detect(keys: Record<string, string>, models: Record<string, string>, health: Record<string, string>): Promise<AgentInfo[]> {
  // Google moved everyone but paid API key and Enterprise users to Antigravity, so Gemini CLI is
  // only listed where it is already installed.
  return Promise.all(
    all().map(async (d): Promise<AgentInfo> => {
      const base = { ...d, spawn: undefined, acp: undefined, key: undefined, model: models[d.id], note: health[d.id] }
      if (d.via === 'cli') {
        // One broken install shows as not found rather than hiding every other agent with it.
        const path = await locate(d.bin!).catch(() => '')
        if (!path) { paths.delete(d.id); return { ...base, found: false, ready: false } }
        // The agents Lunchbox knows have to start, not just be there. A connector is the person's
        // own command, which may not know --version, so being runnable is enough for it.
        const started = d.maker === 'Your connector' ? { ok: true, version: await version(path).catch(() => '') } : await probe(path)
        if (!started.ok) {
          paths.delete(d.id)
          return { ...base, found: false, ready: false, note: `There is a ${d.bin} at ${path}, but it does not start. Install ${d.name} again, then check again.` }
        }
        paths.set(d.id, path)
        if (d.id === 'antigravity') {
          lastKey = agyKey(keys)
          if (!agyKeyMode() || !lastKey) return { ...base, found: true, ready: false, version: started.version || undefined, note: AGY_NEEDS_KEY }
        }
        return { ...base, found: true, ready: true, version: started.version || undefined }
      }
      if (d.via === 'local') {
        const [list, setup] = await Promise.all([listModels(providerOf(d), '').catch(() => null), localSetup(d.id, d.bin!)])
        const chatty = (list ?? []).filter((m) => !/embed/i.test(m))
        setup.running = !!list
        return { ...base, found: setup.installed || !!list, ready: chatty.length > 0, models: chatty, model: models[d.id] || chatty[0], setup }
      }
      // A connector may point at a server that needs no key, such as vLLM on this computer.
      const key = keys[d.key!]
      const mine = d.key!.startsWith('conn:')
      // The model typed into the connector is the one used, unless another was picked since.
      return { ...base, model: base.model || connModels.get(d.id) || undefined, found: mine || !!key, ready: mine || !!key }
    }),
  ).then((list) => list.filter((a) => a.id !== 'gemini' || a.found))
}

// What Claude Code's --model takes: its short names follow the newest of each line, the full ids
// pin a version. Anything else typed in the field is passed through as is.
const CLAUDE_MODELS = ['fable', 'opus', 'sonnet', 'haiku', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']

// Gemini CLI has no command that lists models; these are the ones it accepts by name, newest first.
const GEMINI_MODELS = ['auto-gemini-3', 'gemini-3.1-pro-preview', 'gemini-3-pro-preview', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3.1-flash-lite']

// Google lets other apps run Antigravity only on a Gemini API key, never on a person's Google
// account: an app driving agy under a consumer login can get that account suspended. agy uses a
// key when its own settings name the gemini provider and GEMINI_API_KEY is set; Lunchbox checks
// both before every run and never starts agy any other way.
export const agySettings = () => join(homedir(), '.gemini', 'antigravity-cli', 'settings.json')
export function agyKeyMode() {
  try { return JSON.parse(readFileSync(agySettings(), 'utf8')).modelProvider === 'gemini' } catch { return false }
}
const agyKey = (keys: Record<string, string>) => keys.google || process.env.GEMINI_API_KEY || ''
export const AGY_NEEDS_KEY = 'Google allows apps to run Antigravity only with a Gemini API key, not your Google account. Set it up here in one step.'

// `agy models` prints one model a line: its id, a tab, then the name it shows. A model offered
// at several efforts comes as one id per effort (gemini-3.8-flash-high); agy also takes the bare
// id with --effort, so the list shows each model once and effort is picked beside it.
const LEVEL = /-(minimal|low|medium|high|xhigh|max)$/
const agyEfforts = new Map<string, string[]>()
// The key the last agent check saw, so the model list can be read with it.
let lastKey = ''
async function antigravityModels() {
  const path = paths.get('antigravity') ?? (await locate('agy'))
  if (!path || !agyKeyMode()) return []
  return learnAgyModels(await capture(path, ['models'], 15000, await env(lastKey ? { GEMINI_API_KEY: lastKey } : {})))
}

export function learnAgyModels(out: string) {
  const ids = [...out.matchAll(/^([\w.:/-]+)\t/gm)].map((m) => m[1])
  const bases: string[] = []
  agyEfforts.clear()
  for (const id of ids) {
    const level = id.match(LEVEL)?.[1]
    const base = level ? id.slice(0, -level.length - 1) : id
    if (!bases.includes(base)) bases.push(base)
    if (level) agyEfforts.set(base, [...(agyEfforts.get(base) ?? []), level])
  }
  return bases
}

// The model and effort agy is started with. An id saved with its effort in it still works, and an
// effort the model has no setting for is left out, since agy refuses the whole run over it.
export function agyChoice(model?: string, effort?: string): string[] {
  if (!model) return []
  const level = model.match(LEVEL)?.[1]
  const base = level && agyEfforts.has(model.slice(0, -level.length - 1)) ? model.slice(0, -level.length - 1) : model
  const levels = agyEfforts.get(base) ?? []
  const want = effort && levels.includes(effort) ? effort : base !== model ? level : undefined
  return want ? ['--model', base, '--effort', want] : ['--model', model]
}

// Codex keeps the models this account may pick in its own cache, in the order its picker shows
// them, each with the reasoning efforts it takes.
type CodexModel = { slug?: string; visibility?: string; priority?: number; supported_reasoning_levels?: { effort?: string }[] }
function codexCache(): CodexModel[] {
  try {
    const file = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json')
    const list: CodexModel[] = JSON.parse(readFileSync(file, 'utf8')).models ?? []
    return list.filter((m) => m.slug && m.visibility !== 'hide').sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
  } catch {
    return []
  }
}
const codexModels = () => codexCache().map((m) => m.slug!)
// The model Codex runs when none is picked: the one in its config, else the first it lists.
function codexDefault(list: CodexModel[]) {
  try {
    const conf = readFileSync(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), 'utf8')
    // Only the top of the file, before the first [table], holds the model Codex starts with.
    const top = conf.split(/^\s*\[/m)[0]
    const slug = top.match(/^\s*model\s*=\s*["']([^"']+)["']/m)?.[1]
    const m = slug && list.find((x) => x.slug === slug)
    if (m) return m
    if (slug) return undefined
  } catch {}
  return list[0]
}
// A level the model does not list is left out rather than failing the turn; with no cache to ask,
// Codex is trusted to judge it.
function codexTakes(model: string | undefined, effort: string) {
  const list = codexCache()
  const m = model ? list.find((x) => x.slug === model) : codexDefault(list)
  return !m?.supported_reasoning_levels?.length || m.supported_reasoning_levels.some((l) => l.effort === effort)
}

// What the person can set as effort for an agent with a given model, in order. Empty when the
// tool or model has no such setting. Claude Code takes the same five levels for every model.
export async function effortsFor(id: string, model?: string): Promise<string[]> {
  if (id === 'claude') return ['low', 'medium', 'high', 'xhigh', 'max']
  if (id === 'codex') {
    const list = codexCache()
    const m = model ? list.find((x) => x.slug === model) : codexDefault(list)
    return (m?.supported_reasoning_levels ?? []).map((l) => l.effort!).filter(Boolean)
  }
  if (id === 'antigravity') {
    if (!model) return []
    if (!agyEfforts.size) await antigravityModels()
    const level = model.match(LEVEL)?.[1]
    return agyEfforts.get(model) ?? (level ? agyEfforts.get(model.slice(0, -level.length - 1)) : undefined) ?? []
  }
  return []
}

// Grok prints its models with `grok models`: the default marked with *, the rest with -.
async function grokModels() {
  const path = paths.get('grok') ?? (await locate('grok'))
  if (!path) return []
  const out = await capture(path, ['models'], 8000, await env())
  return [...out.matchAll(/^\s*[*-]\s+([\w.:/-]+)/gm)].map((m) => m[1])
}

export async function modelsFor(id: string, keys: Record<string, string>) {
  const d = def(id)
  if (d?.acp) {
    if (!acpModels(id).length) await testConnector(d.acp, '')
    return acpModels(id)
  }
  if (d?.id === 'claude') return CLAUDE_MODELS
  if (d?.id === 'codex') return codexModels()
  if (d?.id === 'grok') return grokModels()
  if (d?.id === 'gemini') return GEMINI_MODELS
  if (d?.id === 'antigravity') return antigravityModels()
  if (!d || d.via === 'cli') return []
  wear(d, keys)
  const all = await listModels(providerOf(d), keys[d.key!] ?? '')
  return d.via === 'local' ? all.filter((m) => !/embed/i.test(m)) : all
}

export function run(id: string, input: Input, keys: Record<string, string>, onUpdate: (u: Update) => void): Running {
  const d = def(id)
  if (!d) return { done: Promise.resolve(failed(`Unknown agent ${id}`)), stop() {} }
  if (d.acp) {
    let running: Running | undefined
    let stopped = false
    const config = d.acp
    const done = (async () => {
      const path = paths.get(id) || await locate(d.bin!)
      if (stopped) return failed('Stopped')
      if (!path) return failed(`${d.name} is not installed on this computer`)
      const [, ...fixed] = words(config.command ?? '')
      running = runAcp(config, path, [...fixed, ...words(config.args ?? '')], input, onUpdate)
      return running.done
    })().catch((e) => failed((e as Error).message))
    return { done, stop() { stopped = true; running?.stop() } }
  }
  if (d.via !== 'cli') {
    const provider = providerOf(d)
    const ctl = new AbortController()
    const t0 = Date.now()
    wear(d, keys)
    const hands = input.bench ? { bench: input.bench, onStep: (s: { working?: string; acts?: Act[] }) => onUpdate(s), inbox: input.inbox, rounds: input.limits?.toolCalls, same: input.limits?.failures } : undefined
    if (PROVIDERS[provider]?.style === 'ollama') PROVIDERS[provider].unload = !!input.unload
    const done = chat(provider, keys[d.key ?? ''] ?? '', input.model ?? '', input.system, input.prompt, ctl.signal, (delta) => onUpdate({ delta }), input.history, input.cacheKey, hands)
      .then((r) => ({ text: r.text, acts: r.acts, usage: r.usage, denied: [], ms: Date.now() - t0 }))
      .catch((e: Error & { text?: string; acts?: Act[]; usage?: Usage }) => {
        const error = ctl.signal.aborted ? 'Stopped' : e.message
        // Whatever it wrote and did before failing is kept, as it is for a command line agent.
        return { ...failed(error), text: e.text ?? '', acts: e.acts ?? [], usage: e.usage ?? failed('').usage, limit: limitOf(error) ?? undefined, ms: Date.now() - t0 }
      })
    return { done, stop: () => ctl.abort() }
  }
  // Lunchbox can't hold a command line connector to Plan or Ask; it says so instead of running it.
  if (d.maker === 'Your connector' && d.via === 'cli' && (input.access === 'plan' || input.access === 'ask')) {
    return { done: Promise.resolve(failed(`${d.name} runs with full permissions, so it does not run in ${input.access === 'plan' ? 'Plan' : 'Ask'} mode. Switch the room to Auto to use it.`)), stop() {} }
  }
  const { name } = d
  let child: ReturnType<typeof launch> | null = null
  let stopped = false
  let timedOut = false
  const done = (async (): Promise<Result> => {
    const t0 = Date.now()
    const path = paths.get(id) || (await locate(d.bin!))
    if (!path) return failed(`${d.name} is not installed on this computer`)
    const file = join(tmpdir(), `lunchbox-${process.pid}-${t0}-${Math.random().toString(36).slice(2, 8)}.txt`)
    if (id === 'antigravity') {
      if (!agyKeyMode() || !agyKey(keys)) return failed(AGY_NEEDS_KEY)
      lastKey = agyKey(keys)
      if (input.model && !agyEfforts.size) await antigravityModels()
    }
    const spec = d.spawn!(input, file)
    if (id === 'antigravity') spec.env = { ...spec.env, GEMINI_API_KEY: agyKey(keys) }
    // The prompt and the hands token are in these files, so they go however the turn ends.
    try {
      if (spec.file) writeFileSync(file, spec.file, { mode: 0o600 })
      for (const x of spec.extra ?? []) writeFileSync(x.path, x.text, { mode: 0o600 })
      // Stop pressed while the tool was still being found: it never starts.
      if (stopped) return failed('Stopped')
      return await cli(path, spec, t0)
    } finally {
      if (spec.file) rmSync(file, { force: true })
      for (const x of spec.extra ?? []) rmSync(x.path, { force: true })
    }
  })()
  async function cli(path: string, spec: Spec, t0: number): Promise<Result> {
    let proc: ReturnType<typeof launch>
    try {
      const base = await env()
      proc = child = launch(path, spec.args, { cwd: input.cwd, env: { ...base, ...spec.env, ...input.env, ...(input.front ? { PATH: `${input.front}${delimiter}${base.PATH}` } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      return failed(`${name} could not start: ${(err as Error).message}`)
    }
    // Stop pressed while the environment was still being read: the tool has only just started.
    if (stopped) stop(proc)
    let stderr = ''
    let over = false
    proc.stderr?.on('data', (b: Buffer) => { if (stderr.length < 65536) stderr += b.toString() })
    proc.stdin?.on('error', () => {})
    proc.stdin?.end(spec.stdin ?? '')
    const lines = createInterface({ input: proc.stdout! })
    lines.on('line', (raw) => {
      if (over) return
      if (spec.parser.raw) {
        const u = spec.parser.raw(raw)
        if (u) onUpdate(u)
        return
      }
      if (!raw.startsWith('{')) return
      try {
        const u = spec.parser.line(JSON.parse(raw))
        if (u) onUpdate(u)
      } catch {}
    })
    // A turn runs until it ends or is stopped, unless the person set a time limit.
    const minutes = input.limits?.minutes
    const cap = minutes ? setTimeout(() => { timedOut = true; stop(proc) }, minutes * 60_000) : undefined
    const code = await new Promise<number | null>((ok) => {
      proc.on('close', ok)
      // A background process the CLI started can hold its output open long after the CLI is done.
      proc.on('exit', (c) => setTimeout(() => ok(c), 2000))
      proc.on('error', (e) => { stderr += String(e); ok(-1) })
    })
    over = true
    clearTimeout(cap)
    const turn = spec.parser.turn
    // The CLI's final answer is only its last message. When the turn wrote before that too, keep it all.
    const text = (turn.final && turn.text.trim().endsWith(turn.final.trim()) ? turn.text : turn.final || turn.text).trim()
    let error = turn.error
    if (timedOut) error = `${name} was still working after ${minutes} minutes, the limit set in Settings, so Lunchbox stopped it`
    else if (stopped) error = 'Stopped'
    // A crash partway through keeps what was written, but it is not a finished answer.
    else if (code !== 0 && !error) error = reason(stderr) || `${name} exited with code ${code}`
    const limit = (error && limitOf(error)) || (code !== 0 && !text ? limitOf(stderr) : null)
    return { text, acts: turn.acts, usage: turn.usage, meter: turn.meter, session: turn.session, model: turn.model ?? input.model, first: turn.first, last: turn.last, quick: turn.quick, error, limit: limit ?? undefined, denied: turn.denied, ms: Date.now() - t0 }
  }
  return { done, stop: () => { stopped = true; if (child) stop(child) } }
}

function failed(error: string): Result {
  return { text: '', acts: [], usage: { input: 0, output: 0, cached: 0, cost: 0 }, error, denied: [], ms: 0 }
}

export { PROVIDERS }

// Checks a connector before it is saved: the command is on this computer, or the API answers
// with its list of models.
export async function testConnector(c: Connector, key: string, extra = ''): Promise<{ ok: boolean; note: string; models?: string[] }> {
  if (c.kind === 'acp') {
    const [bin, ...fixed] = words(c.command ?? '')
    const path = bin ? await locate(bin) : ''
    if (!path) return { ok: false, note: `${bin || 'The command'} was not found on this computer` }
    const r = await runAcp(c, path, [...fixed, ...words(c.args ?? '')], { prompt: '', system: '', cwd: homedir(), access: 'plan' }, () => {}, true).done
    return { ok: !r.error, note: r.error || r.text, models: acpModels(c.id) }
  }
  if (c.kind === 'cli') {
    const [bin] = words(c.command ?? '')
    const path = bin ? await locate(bin) : ''
    if (!path) return { ok: false, note: `${bin || 'The command'} was not found on this computer` }
    const v = await version(path).catch(() => '')
    return { ok: true, note: `Found at ${path}${v ? `, version ${v}` : ''}` }
  }
  if (!/^https?:\/\//.test(c.base ?? '')) return { ok: false, note: 'The address should start with https:// or http://' }
  const id = `test:${Date.now()}`
  PROVIDERS[id] = { base: c.base!.replace(/\/+$/, ''), style: c.kind, prefer: /./, extra: parseHeaders(extra) }
  try {
    const models = await listModels(id, key)
    return { ok: true, note: models.length ? `Connected, ${models.length} model${models.length > 1 ? 's' : ''}` : 'Connected', models }
  } catch (e) {
    return { ok: false, note: (e as Error).message || 'No answer from that address' }
  } finally {
    delete PROVIDERS[id]
  }
}

// Which of these commands are installed, for offering the ones already on this computer.
export async function installed(bins: string[]) {
  const out: Record<string, boolean> = {}
  await Promise.all(bins.slice(0, 20).map(async (b) => { out[b] = !!(await locate(b)) }))
  return out
}
