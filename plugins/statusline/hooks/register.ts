import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, ModelUsage, Register, SessionPromptCache } from 'claude-code'

import type { Hits } from '../types'

// The main status line:
//   model effort | folder | tokens | ctx % | age | cache | repo | sprint
//
// One agent's row in the agent list:
//   name | model effort | label | folder | tokens | ctx % | end status | age |
//   cache | repo | sprint
// The items a row shares with the main status line keep that line's order, and
// times use its format. Folder (its name only), repo and sprint show only where
// they differ from those of where the session works.

const NAME_MAX = 24
const LABEL_MIN = 10
const LABEL_MAX_UNMEASURED = 40
const REFRESH_MS = 5000
// With no agent rows only the main line is redrawn, every sixth tick (30 s).
const MAIN_TICKS = 6
const hits = atom({ plugin: 'statusline', key: 'hits' } as const, null)

// The session's effort, as last seen. No call answers it: each request of the
// main conversation carries it, and so does the welcome header, but that one
// names an agent's while the agent's transcript is on screen. So a changed
// header waits until the band above the prompt, which is drawn after it, says
// that the main transcript is on screen.
let effort = ''
let headerEffort = ''
let unconfirmed: string | null = null
let isAgentInView = false
// What the engine's context breakdown says of the model, kept until the next
// response: its display name, and the window that compaction leaves it.
let measured = { key: '', model: '', window: 0 }

// Records: ~/.claude/session-wt/<session id>[.<agent id>] each hold the root of
// the linked git worktree that a tool call of the session, or of that agent,
// named last. Sessions start in the main checkout and work in worktrees, which
// Claude Code's cwd never follows. A path in the main checkout clears nothing.

// Ids that may stand in a record's file name.
const ID = /^[A-Za-z0-9_-]+$/
// The tools whose input names paths, and the fields that hold them.
const TRACKED = ['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Grep', 'Glob']
const PATH_FIELDS = ['file_path', 'path', 'notebook_path', 'pattern', 'command']
// How much of one call's input is searched.
const INPUT_MAX = 16384
const TOKENS_MAX = 2000
const RECORD_MAX_AGE_MS = 15 * 24 * 3600 * 1000
// How long one call's search for its worktree may take, and then the writing of
// its records: together the 10 s that the hook this replaces had.
const SEARCH_MS = 8000
const WRITE_MS = 2000
// The records being written, one call after another, so the last one named wins.
let tracking: Promise<unknown> = Promise.resolve()
// The files written but not yet moved into place, each under a name of its own.
const unplaced = new Set<string>()
let writes = 0

// Lengths and cuts count characters, not UTF-16 units.
const len = (text: string) => [...text].length
const cut = (text: string, max: number) => [...text].slice(0, max).join('')
// `body` draws escape sequences and line breaks: control characters (C0, DEL,
// C1) in text from outside become spaces.
const plain = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const baseName = (path: string) => plain(path.split(/[\\/]/).filter(Boolean).at(-1) ?? '')
const two = (n: number) => String(n).padStart(2, '0')

/** A duration as "45s", "59m", "3h12m" or "2d04h". */
function span(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${two(minutes % 60)}m`
  return `${Math.floor(hours / 24)}d${two(hours % 24)}h`
}

/** A token count as "812" or "45.2k". */
function ktok(tokens: number): string {
  return tokens < 1000 ? String(tokens) : `${(Math.floor((tokens + 50) / 100) / 10).toFixed(1)}k`
}

/** "claude-opus-4-8-20260101" and "high" as "Opus 4.8 high". */
function modelText(agent: AgentInfo): string {
  const id = (agent.model ?? '').replace(/^claude-/, '').replace(/\[1m\]$/, '').replace(/-\d{8}$/, '')
  const [family = '', ...version] = id.split('-')
  const name = family.charAt(0).toUpperCase() + family.slice(1)
  return plain([name, version.join('.'), String(agent.effort ?? '')].filter(Boolean).join(' '))
}

function endText(agent: AgentInfo): string {
  if (agent.taskStatus === 'running' || agent.taskStatus === 'pending') return ''
  return agent.taskStatus === 'completed' ? 'done' : agent.taskStatus
}

/** "cache 3m/5m, 87% hit": what is left of the cache's lifetime, and its share of all input. */
function cacheText(agent: AgentInfo, now: number): string {
  const last = agent.lastRequest
  if (!last) return ''
  const ttl = last.cacheTtl === '1h' ? 3600 : 300
  const left = Math.floor(last.at / 1000) + ttl - Math.floor(now / 1000)
  const life = left > 0 ? `cache ${span(left)}/${last.cacheTtl ?? '5m'}` : 'cache cold'
  let read = 0
  let input = 0
  for (const u of agent.usage ?? []) {
    read += u.cache_read_input_tokens
    input += u.cache_read_input_tokens + u.cache_creation_input_tokens + u.input_tokens
  }
  return input > 0 ? `${life}, ${Math.round((read * 100) / input)}% hit` : life
}

/** "cache 3m/5m, 87% hit" of the main conversation, whose expiry the engine gives. */
function mainCacheText(cache: SessionPromptCache | undefined, total: Hits | null, now: number): string {
  if (!cache) return ''
  const left = cache.expiresAt === undefined ? null : Math.floor(cache.expiresAt / 1000) - Math.floor(now / 1000)
  let life = 'cache cold'
  if (cache.isWarm && left === null) life = `cache warm ${cache.ttl}`
  else if (cache.isWarm && left !== null && left > 0) life = `cache ${span(left)}/${cache.ttl}`
  return total && total.input > 0 ? `${life}, ${Math.round((total.read * 100) / total.input)}% hit` : life
}

/** The repository and sprint of the checkout holding `dir`, '' for what is not known. */
async function describe($: EngineInterface, dir: string): Promise<{ repo: string; sprint: string }> {
  const copy = await $.vcs.detect({ path: dir }).catch(() => null)
  if (!copy) return { repo: '', sprint: '' }
  const repo = baseName(copy.mainRoot ?? copy.root)
  // The branch names the sprint (sprint/NN-slug, or sprintNN-slug). Off a
  // sprint branch, the latest assigned number is only a guess, marked "?".
  const named = /^sprint[/_-]?(\d+)([/_-]|$)/.exec(copy.branch ?? '')
  if (named) return { repo, sprint: `S${named[1]}` }
  const index = await $.fs.read(`${copy.root}/docs/SPRINT-INDEX.md`).catch(() => '')
  const latest = /Latest assigned sprint `NN`: `(\d+)`/.exec(index)
  return { repo, sprint: latest ? `S${latest[1]}?` : '' }
}

/**
 * `path` in the one form paths are compared, opened and recorded in. On Windows
 * the engine gives C:\x, and a record that the script before this mod wrote
 * holds Git Bash's /c/x: both become C:/x.
 */
function norm(path: string, isWindows: boolean): string {
  if (!isWindows) return path
  return path.replaceAll('\\', '/').replace(/^(?:\/([a-z])|([a-z]):)(?=\/|$)/i, (_, a, b) => `${(a ?? b).toUpperCase()}:`)
}

const homeOf = async ($: EngineInterface, isWindows: boolean) =>
  norm((await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '', isWindows)

const recordsDir = (home: string) => `${home}/.claude/session-wt`

/**
 * The worktree root in the record `key`, '' where there is none or the worktree
 * has since been removed.
 */
async function recorded($: EngineInterface, key: string, isWindows: boolean): Promise<string> {
  const text = await $.fs.read(`${recordsDir(await homeOf($, isWindows))}/${key}`).catch(() => '')
  const root = norm(text.split('\n')[0] ?? '', isWindows)
  if (!root) return ''
  const git = await $.fs.stat(`${root}/.git`).catch(() => null)
  return git?.kind === 'file' ? root : ''
}

/**
 * The absolute paths `text` names, in the form this OS opens. A command may give
 * them in the other OS's form: C:\x is /mnt/c/x in WSL, where
 * \\wsl.localhost\<this distro>\x is /x. On Windows only paths on a drive count:
 * the engine opens no network path, and Git Bash's own /tmp or /home it cannot place.
 */
function pathsIn(text: string, home: string, isWindows: boolean, distro: string): string[] {
  return text.slice(0, INPUT_MAX).split(/[ \t\r\n"'`;|&<>(){}]+/).slice(0, TOKENS_MAX)
    .map(token => token.slice(token.lastIndexOf('=') + 1))
    .filter(token => /^(~\/|[A-Za-z]:[\\/]|\\\\|\/)/.test(token))
    .map(token => {
      const isNetwork = /^[\\/]{2}/.test(token)
      const path = token.replace(/[\\/]+/g, '/').replace(/^~(?=\/)/, () => home)
      if (isWindows) return isNetwork ? '' : norm(path.replace(/^\/mnt(?=\/[a-z](\/|$))/, ''), true)
      const share = isNetwork ? /^\/wsl(?:\.localhost|\$)\/([^/]+)(.*)$/.exec(path) : null
      if (share && share[1] === distro) return share[2] ?? ''
      return path.replace(/^([A-Za-z]):(?=\/)/, (_, drive) => `/mnt/${drive.toLowerCase()}`)
    })
    .filter(path => !isWindows || /^[A-Z]:/.test(path))
}

/**
 * The root of the linked worktree holding `path`, '' for none: the nearest
 * folder with a .git, where that is a file. `seen` keeps the answer for each
 * folder passed. Looks no further once `isOver`.
 */
async function worktreeOf($: EngineInterface, path: string, seen: Map<string, string>, isOver: () => boolean): Promise<string> {
  const passed: string[] = []
  let root = ''
  for (let dir = path.replace(/\/+$/, ''); dir && !isOver(); dir = dir.replace(/\/?[^/]*$/, '')) {
    const known = seen.get(dir)
    if (known !== undefined) {
      root = known
      break
    }
    passed.push(dir)
    const git = await $.fs.stat(`${dir}/.git`).catch(() => null)
    if (git?.kind === 'file') root = dir
    if (git?.kind === 'file' || git?.kind === 'dir') break
  }
  for (const dir of passed) seen.set(dir, root)
  return root
}

/**
 * What `work` comes to, or undefined where it takes longer than `ms`. Nothing
 * stops a call under way, so `work` asks `isOver` before it goes on to the next.
 */
async function within<T>($: EngineInterface, ms: number, work: (isOver: () => boolean) => Promise<T>): Promise<T | undefined> {
  let over = false
  let timer: { cancel: () => void } | undefined
  const end = new Promise<undefined>(resolve => {
    timer = $.clock.after(ms, () => {
      over = true
      resolve(undefined)
    })
  })
  return Promise.race([work(() => over), end]).finally(() => timer?.cancel())
}

/** Writes `root` as the record `key`, unless it says so already. A new record clears out the old ones. */
async function record($: EngineInterface, dir: string, key: string, root: string, isOver: () => boolean) {
  const file = `${dir}/${key}`
  const was = await $.fs.read(file).catch(() => null)
  if (was?.split('\n')[0] === root) return
  if (was === null) {
    const now = await $.clock.now()
    for (const entry of await $.fs.list(dir).catch(() => [])) {
      if (isOver()) return
      if (entry.kind === 'file' && now - entry.mtimeMs >= RECORD_MAX_AGE_MS) await $.fs.remove(`${dir}/${entry.name}`).catch(() => {})
    }
  }
  if (isOver()) return
  // Moved into place, so that no reader finds it half written. No id holds a "~".
  const part = `${file}~${++writes}`
  unplaced.add(part)
  await $.fs.write(part, `${root}\n`)
  if (isOver()) return
  await $.fs.rename(part, file)
  unplaced.delete(part)
}

/** The last worktree that a tool call's input names, and the folder its record goes in. */
async function namedIn($: EngineInterface, input: unknown, isOver: () => boolean): Promise<{ dir: string; root: string } | undefined> {
  const fields = (input ?? {}) as Record<string, unknown>
  const text = PATH_FIELDS.map(field => fields[field]).filter(value => typeof value === 'string').join('\n')
  const isWindows = (await $.session.info()).platform === 'windows'
  const home = await homeOf($, isWindows)
  const distro = (await $.env.get('WSL_DISTRO_NAME')) ?? ''
  const seen = new Map<string, string>()
  for (const path of pathsIn(text, home, isWindows, distro).reverse()) {
    const root = await worktreeOf($, path, seen, isOver)
    if (root) return { dir: recordsDir(home), root }
  }
  return undefined
}

/** Records the last worktree that a tool call's input names, for the session and for the agent that made it. */
async function track($: EngineInterface, id: string, agentId: string | undefined, input: unknown) {
  // The search starts at once; only the writing waits for the calls before.
  const search = within($, SEARCH_MS, isOver => namedIn($, input, isOver)).catch(() => undefined)
  await tracking
  const named = await search
  if (!named || !ID.test(id)) return
  const { dir, root } = named
  await within($, WRITE_MS, async isOver => {
    // A move that an earlier call left unanswered must not land after this
    // call's: without its file it does nothing.
    for (const part of unplaced) {
      await $.fs.remove(part).catch(() => {})
      if (isOver()) return
      unplaced.delete(part)
    }
    await record($, dir, id, root, isOver)
    if (agentId !== undefined && ID.test(agentId) && !isOver()) await record($, dir, `${id}.${agentId}`, root, isOver)
  })
}

/** Where the session works: its recorded worktree, else its own folder. */
async function mainDir($: EngineInterface, id: string, sessionDir: string, isWindows: boolean): Promise<string> {
  return (ID.test(id) && (await recorded($, id, isWindows))) || sessionDir
}

/** The main status line's text. */
async function mainLine($: EngineInterface): Promise<string> {
  const [id, cwd, { platform }, model, usage, now, total] = await Promise.all([
    $.session.id(), $.session.cwd(), $.session.info(), $.session.model(), $.session.usage(), $.clock.now(), read($, hits),
  ])
  const { tokens = 0, window } = usage.context
  const key = [id, model, window, tokens].join(' ')
  if (measured.key !== key) {
    const { breakdown } = (await $.session.usage({ breakdown: 'summary' })).context
    measured = { key, model: breakdown?.modelLabel ?? model, window: breakdown?.rawMaxTokens ?? window }
  }

  const isWindows = platform === 'windows'
  const dir = await mainDir($, id, norm(cwd, isWindows), isWindows)
  const home = await homeOf($, isWindows)
  const folder = home && (dir === home || dir.startsWith(`${home}/`)) ? `~${dir.slice(home.length)}` : dir
  const { repo, sprint } = await describe($, dir)
  return [
    plain([measured.model, effort].filter(Boolean).join(' ')),
    plain(folder),
    // Unlike a row's, a whole number of thousands has no decimal: "41k".
    `${tokens < 1000 ? tokens : `${Math.round(tokens / 100) / 10}k`} tok`,
    // Compaction leaves "0 tok | ctx 0%"; before the first request, which is
    // what makes a prompt cache, there is no share to give.
    (tokens > 0 || usage.promptCache) && measured.window > 0 ? `ctx ${Math.min(100, Math.round((tokens * 100) / measured.window))}%` : '',
    `age ${span(Math.max(0, Math.floor(now / 1000) - Math.floor(usage.startedAt / 1000)))}`,
    mainCacheText(usage.promptCache, total?.id === id ? total : null, now),
    repo,
    sprint,
  ].filter(Boolean).join(' | ')
}

/** Adds one request of the main conversation to the session's input tokens. */
async function count($: EngineInterface, usage: ModelUsage) {
  const id = await $.session.id()
  await update($, hits, was => {
    const { read, input } = was?.id === id ? was : { read: 0, input: 0 }
    return {
      id,
      read: read + usage.cache_read_input_tokens,
      input: input + usage.cache_read_input_tokens + usage.cache_creation_input_tokens + usage.input_tokens,
    }
  })
}

/** Folder, repo and sprint of an agent that works elsewhere than the session does. */
async function placeOf($: EngineInterface, agent: AgentInfo) {
  const none = { folder: '', repo: '', sprint: '' }
  const [id, cwd, { platform }] = await Promise.all([$.session.id(), $.session.cwd(), $.session.info()])
  const isWindows = platform === 'windows'
  const sessionDir = norm(cwd, isWindows)
  const agentDir = norm(agent.cwd, isWindows)
  const hasId = ID.test(id)
  // Where it works: its own record; else its cwd when that is not the session's
  // (an isolated agent); else where the session works, and nothing differs.
  const own = (hasId && ID.test(agent.id) && (await recorded($, `${id}.${agent.id}`, isWindows)))
    || (agentDir !== sessionDir && agentDir)
  if (!own) return none
  const main = await mainDir($, id, sessionDir, isWindows)
  if (own === main) return none
  const [at, session] = await Promise.all([describe($, own), describe($, main)])
  const folder = baseName(own)
  return {
    folder,
    repo: at.repo !== session.repo && at.repo !== folder ? at.repo : '',
    sprint: at.sprint !== session.sprint ? at.sprint : '',
  }
}

const nameOf = (agent: AgentInfo) => plain(agent.name || agent.type)

/** How many agents with a row stand above this one in the tree. */
function levelOf(agent: AgentInfo, rows: AgentInfo[]): number {
  let level = 0
  let parent = rows.find(row => row.id === agent.parentId)
  while (parent && level < rows.length) {
    level++
    const above = parent.parentId
    parent = rows.find(row => row.id === above)
  }
  return level
}

export const register: Register = on => {
  // The engine asks for a row or the main line again only when its data
  // changes, which stops during one long tool call and while the session is
  // idle; ages and cache countdowns still move.
  on('session.start', ($, e, next) => {
    let ticks = 0
    $.clock.every(REFRESH_MS, async () => {
      const isMainDue = ++ticks % MAIN_TICKS === 0
      if (isMainDue || (await $.agent.list()).some(agent => agent.hasRow)) $.ui.invalidate('ui.render')
    })
    return next(e)
  })

  // The main conversation's requests. The write redraws the main line. It runs
  // on a timer of its own: the request neither waits for it nor fails with it.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    effort = String(e.effort ?? '')
    const step = yield* next(e)
    const usage = step.usage
    if (usage) $.clock.after(0, () => count($, usage).catch(() => {}))
    return step
  })

  // Observes: the call's result goes on at once and the record is written behind
  // it. A headless run's exit waits for the write.
  on('classic.PostToolUse', { tool_name: TRACKED }, ($, e, next) => {
    tracking = track($, e.session_id, e.agent_id, e.tool_input).catch(() => {})
    $.session.waitUntil(tracking, { label: 'worktree record' })
    return next(e)
  })

  // "Opus 5.6 with high effort": names the effort before the first request, and
  // a change of it before the next one.
  // Asks for no redraw: that could bring the band's old view back as the answer.
  on('ui.render', { component: 'Welcome' }, ($, e, next) => {
    if (e.props.isLive && e.props.model && !isAgentInView) {
      const shown = / with (\S+) effort$/.exec(e.props.model)?.[1] ?? ''
      unconfirmed = shown === headerEffort ? null : shown
    }
    return next(e)
  })

  // Draws nothing: says whose transcript is on screen. Another surface's band
  // does not speak for the terminal, the only one with the header.
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    if (e.surface === 'terminal') {
      isAgentInView = e.props.view.agentId !== undefined
      if (!isAgentInView && unconfirmed !== null) {
        effort = headerEffort = unconfirmed
        $.ui.invalidate('ui.render')
      }
      unconfirmed = null
    }
    return next(e)
  })

  // `text` arrives set where a statusLine setting drew the line: replaced.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) =>
    next({ ...e, props: { ...e.props, text: await mainLine($) } }))

  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    const agent = e.props
    const [agents, now, place] = await Promise.all([$.agent.list(), $.clock.now(), placeOf($, agent)])

    const rows = agents.filter(other => agent.rowIds.includes(other.id))
    const width = Math.min(NAME_MAX, Math.max(...[agent, ...rows].map(row => len(nameOf(row)))))
    const name = cut(nameOf(agent), width)
    const head = [name + ' '.repeat(width - len(name)), modelText(agent)].filter(Boolean).join(' | ')

    const tokens = agent.tokenCount
    const window = agent.contextWindowSize ?? 0
    const age = Math.max(0, Math.floor(now / 1000) - Math.floor(agent.startTime / 1000))
    const tail = [
      place.folder,
      tokens > 0 ? `${ktok(tokens)} tok` : '',
      tokens > 0 && window > 0 ? `ctx ${Math.round((tokens * 100) / window)}%` : '',
      endText(agent),
      agent.startTime > 0 ? `age ${span(age)}` : '',
      cacheText(agent, now),
      place.repo,
      place.sprint,
    ].filter(Boolean).join(' | ')

    // The label takes what width is left, so the fields after it stay visible.
    // `columns` is a top-level row's width; a nested row's connector takes two a
    // level. A surface that measures no columns cuts the row itself, so there
    // the label has a fixed cap.
    const columns = agent.columns ? Math.max(1, agent.columns - 2 * levelOf(agent, rows)) : 0
    const room = columns > 0
      ? Math.max(LABEL_MIN, columns - len(head) - 3 - (tail ? len(tail) + 3 : 0))
      : LABEL_MAX_UNMEASURED
    let label = plain(agent.label)
    if (len(label) > room) label = `${cut(label, room - 1)}…`
    const row = [head, label, tail].filter(Boolean).join(' | ')
    // `body` arrives set where a subagentStatusLine setting drew the row: replaced.
    return next({ ...e, props: { ...agent, body: columns > 0 ? cut(row, columns) : row } })
  })
}
