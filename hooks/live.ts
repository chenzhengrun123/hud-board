import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Agent, Job, Ledger, Limit, Live, Reading, Tool } from '../types'
import { contextLimit } from './ui/text'

// 本窗口的实时数据：额度、上下文、子代理、后台命令、工具和待办。都从引擎直接拿，不启动进程。
const reading = atom({ plugin: 'hud-board', key: 'reading' } as const, null, { shape: 'v2-1' })
const status = atom({ plugin: 'hud-board', key: 'status' } as const, 'idle')
const agents = atom({ plugin: 'hud-board', key: 'agents' } as const, [], { shape: 'v2-1' })
const jobs = atom({ plugin: 'hud-board', key: 'jobs' } as const, [], { shape: 'v2-1' })
const tools = atom({ plugin: 'hud-board', key: 'tools' } as const, [], { shape: 'v2-1' })
const tasks = atom({ plugin: 'hud-board', key: 'tasks' } as const, [], { shape: 'v2-1' })
const growth = atom({ plugin: 'hud-board', key: 'growth' } as const, { last: null, steps: [] }, { shape: 'v2-1' })
const branch = atom({ plugin: 'hud-board', key: 'branch' } as const, null, { shape: 'v2-1' })
// 由 track.ts 写入，这里只读；引擎要求每个文件各自声明
const changes = atom({ plugin: 'hud-board', key: 'changes' } as const, null, { shape: 'changes-1' })

/** 内容没变就不写，免得面板白白重画 */
const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// —— 额度与上下文 ——
// 最近一次读数的时刻：花费要和明细按时刻对账，不能用发送时刻
let readAt = 0
export const readingAt = () => readAt
// 最近一次收到回复的时刻：额度读数只在那时才是新的，不能把轮询时刻当成读数时刻
let heardAt = 0
export async function heard($: EngineInterface) { heardAt = await $.clock.now() }

/** isFull 时顺带估算上下文分类（本地估算，不发请求，但比较费时），否则沿用上次的分类 */
export async function pullReading($: EngineInterface, isFull: boolean) {
  let usage = await $.session.usage(isFull ? { breakdown: 'summary' } : undefined)
  // 还不知道压缩点在哪（刚换过对话），就补一次完整的，免得把整个窗口当成上限
  if (!usage.context.breakdown && usage.context.tokens !== undefined && !(await read($, reading))?.context) usage = await $.session.usage({ breakdown: 'summary' })
  readAt = await $.clock.now()
  const [model, percent] = await Promise.all([$.session.model().catch(() => ''), $.env.get('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE').catch(() => undefined)])
  const pct = Number(percent)
  const { context, promptCache: cache } = usage
  // 主对话最近一次请求的时刻 = 缓存过期时刻 − 缓存寿命；面板重载后靠它找回读数的时间
  const askedAt = cache?.expiresAt === undefined ? 0 : cache.expiresAt - (cache.ttl === '1h' ? 3_600_000 : 300_000)
  const change = (old: Reading | null): Reading => {
    // 换对话后引擎会暂时不给读数，先留着上次的；说不清是什么时候读到的不要，免得旧数冒充新数
    const limits: Limit[] = (usage.rateLimits.length === 0 ? old?.limits ?? [] : usage.rateLimits.map(x => ({
      kind: x.kind, percent: x.percentUsed, resetsAt: x.resetsAt ? Date.parse(x.resetsAt) : null,
      seenAt: Math.max(heardAt, askedAt, old?.limits.find(l => l.kind === x.kind)?.seenAt ?? 0),
    }))).filter(x => x.seenAt > 0)
    const compactAt = context.breakdown ? (context.breakdown.isAutoCompactEnabled ? context.breakdown.autoCompactThreshold ?? null : null) : undefined
    const kept = old?.context && old.context.window === context.window ? old.context : null
    return {
      model, limits, startedAt: usage.startedAt, usd: usage.cost?.usd ?? null, cacheUntil: cache?.expiresAt ?? null,
      context: context.tokens === undefined ? null : {
        tokens: context.tokens, window: context.window, perTurn: null,
        ...(compactAt === undefined && kept ? { limit: kept.limit, isCompactPoint: kept.isCompactPoint } : contextLimit(context.window, compactAt ?? null, pct > 0 && pct <= 100 ? pct : null)),
        categories: context.breakdown
          ? context.breakdown.categories.filter(x => x.kind === 'used' && x.tokens > 0).map(x => ({ id: x.id ?? '', name: x.name, tokens: x.tokens })).sort((a, b) => b.tokens - a.tokens)
          : kept?.categories ?? [],
      },
    }
  }
  const old = await read($, reading)
  if (!isSame(old, change(old))) await update($, reading, change)
}

/** 一轮结束时记一次上下文大小；压缩后变小的那次不算涨幅 */
export async function endTurn($: EngineInterface) {
  const tokens = (await read($, reading))?.context?.tokens ?? null
  await update($, growth, old => ({ last: tokens, steps: tokens !== null && old.last !== null && tokens > old.last ? [...old.steps, tokens - old.last].slice(-5) : old.steps }))
}

// —— 状态 ——
export async function setStatus($: EngineInterface, state: 'busy' | 'waiting' | 'idle' | undefined) {
  if (!state) return
  const next = state === 'busy' ? 'working' : state
  if ((await read($, status)) !== next) await update($, status, () => next)
}

// —— 子代理 ——
export const isBusy = (a: Pick<Agent, 'status'>) => a.status === 'running' || a.status === 'pending' || a.status === 'waiting'

/** 引擎会清掉结束已久的子代理，所以自己留最近 12 个。只有亲眼看到它从在跑变成结束，才记结束时刻，否则留空 */
export function mergeAgents(old: Agent[], list: Omit<Agent, 'end'>[], now: number): Agent[] {
  const live = new Set(list.map(a => a.id))
  const all = new Map(old.map(a => [a.id, live.has(a.id) || !isBusy(a) ? a : { ...a, status: 'completed' as const, end: now }]))
  for (const a of list) {
    const was = all.get(a.id)
    all.set(a.id, { ...a, end: isBusy(a) ? null : was && isBusy(was) ? now : was?.end ?? null })
  }
  return [...all.values()].sort((a, b) => a.start - b.start).slice(-12)
}
export async function pullAgents($: EngineInterface) {
  const list = await $.agent.list().catch(() => null)
  if (!list) return
  const now = await $.clock.now()
  const change = (old: Agent[]) => mergeAgents(old, list.map(a => ({
    id: a.id, type: a.type, text: a.description, label: a.label, model: a.model ?? '', tokens: a.tokenCount, status: a.status, start: a.startTime,
  })), now)
  const old = await read($, agents)
  if (!isSame(old, change(old))) await update($, agents, change)
}

// —— 工具、后台命令、待办（只看主对话的；后台命令也收子代理启动的）——
type Call = { tool: string; tool_use_id: string; agentId?: string }
type Ran = { result?: unknown; isError?: boolean; deny?: string }
const str = (x: unknown) => (typeof x === 'string' ? x : '')

/** 工具开跑时调用；返回的函数在跑完后调用 */
export async function noteTool($: EngineInterface, call: Call) {
  const args = call as unknown as Record<string, unknown>
  // 用调用自带的说明代替一长串命令
  const target = [args.description, args.file_path, args.notebook_path, args.query, args.pattern, args.skill, args.url, args.subject, args.command].map(str).find(x => x !== '') ?? ''
  const start = await $.clock.now()
  const one: Tool = { id: call.tool_use_id, name: call.tool, target: target.slice(0, 200), status: 'running', start, end: null }
  if (!call.agentId) await update($, tools, old => [one, ...old].slice(0, 10))
  return async (ran: Ran | null) => {
    const end = await $.clock.now()
    const isBad = !ran || ran.isError === true || ran.deny !== undefined
    if (!call.agentId) await update($, tools, old => old.map(t => (t.id === one.id ? { ...t, status: isBad ? 'error' as const : 'completed' as const, end } : t)))
    if (isBad || typeof ran.result !== 'object' || ran.result === null) return
    const result = ran.result as Record<string, unknown>
    await noteJob($, call.tool, result, target)
    if (!call.agentId) await noteTask($, call.tool, args, result)
  }
}

async function noteJob($: EngineInterface, tool: string, result: Record<string, unknown>, text: string) {
  const id = str(result.backgroundTaskId) || (tool === 'Monitor' ? str(result.taskId) : '')
  if (id !== '') await update($, jobs, old => [...old.filter(x => x.id !== id), { id, text: text || tool }])
  if (tool === 'TaskStop') await dropJob($, str(result.task_id))
}
async function dropJob($: EngineInterface, id: string) {
  await update($, jobs, old => (old.some(x => x.id === id) ? old.filter(x => x.id !== id) : old))
}
/** 后台命令结束时引擎会发一条通知，随时可能来，不必等这一轮结束 */
export async function noteNotice($: EngineInterface, text: string) {
  for (const [, body = ''] of text.matchAll(/<task-notification>([^]*?)<\/task-notification>/g)) {
    const id = /<task-id>([^<]+)</.exec(body)?.[1]
    if (id && /<status>(completed|failed|killed|stopped)</.test(body)) await dropJob($, id.trim())
  }
}
/** 一轮结束时引擎会列出还在跑的，以它为准 */
export async function setJobs($: EngineInterface, list: Job[]) { await update($, jobs, () => list) }

async function noteTask($: EngineInterface, tool: string, args: Record<string, unknown>, result: Record<string, unknown>) {
  const state = (x: unknown) => (x === 'completed' || x === 'in_progress' ? x : 'pending')
  const listOf = (x: unknown) => (Array.isArray(x) ? x as Record<string, unknown>[] : [])
  if (tool === 'TodoWrite') await update($, tasks, () => listOf(result.newTodos).map((t, i) => ({ id: String(i), text: str(t.content), status: state(t.status) })))
  if (tool === 'TaskList') await update($, tasks, () => listOf(result.tasks).map(t => ({ id: str(t.id), text: str(t.subject), status: state(t.status) })))
  if (tool === 'TaskCreate') {
    const { id, subject } = (result.task ?? {}) as Record<string, unknown>
    if (id) await update($, tasks, old => [...old.filter(t => t.id !== str(id)), { id: str(id), text: str(subject), status: 'pending' as const }])
  }
  if (tool === 'TaskUpdate' && result.success !== false) {
    await update($, tasks, old => (args.status === 'deleted' ? old.filter(t => t.id !== args.taskId)
      : old.map(t => (t.id === args.taskId ? { ...t, text: str(args.subject) || t.text, status: args.status === undefined ? t.status : state(args.status) } : t))))
  }
}

/** 换了对话（清空、恢复、回退）：旧对话的东西不再算数。还在跑的子代理下一次读取会重新出现；后台命令属于窗口，不清 */
export async function clearLive($: EngineInterface) {
  await update($, agents, () => [])
  await update($, tools, () => [])
  await update($, tasks, () => [])
  await update($, growth, () => ({ last: null, steps: [] }))
}

export async function setBranch($: EngineInterface, value: Live['branch']) { await update($, branch, () => value) }

/** 亲眼看到的优先，不够的用对话记录里找回的补上；同一个编号只留一份 */
function fill<T extends { id: string }>(seen: T[], found: T[] | undefined): T[] {
  const ids = new Set(seen.map(x => x.id))
  return [...seen, ...(found ?? []).filter(x => !ids.has(x.id))]
}

/** 拼成界面要的样子；画面板和写心跳都用它 */
export async function liveOf($: EngineInterface, ledger: Ledger | null): Promise<(Live & Pick<Reading, 'usd'>) | null> {
  const now = await read($, reading)
  if (!now) return null
  // 至少有两轮的涨幅才估“还能聊几轮”
  const { steps } = await read($, growth)
  const [found, todos] = [ledger?.recent, await read($, tasks)]
  return {
    ...now,
    // 引擎给没标题的对话填了占位字，别把它当成标题写进心跳
    title: ledger?.sessions.find(s => s.isSelf)?.title.replace(/^（无标题）$/, '') ?? '',
    state: await read($, status),
    branch: await read($, branch),
    context: now.context && { ...now.context, perTurn: steps.length > 1 ? Math.round(steps.reduce((n, x) => n + x, 0) / steps.length) : null },
    agents: fill(await read($, agents), found?.agents).sort((a, b) => a.start - b.start).slice(-12),
    jobs: await read($, jobs), changes: await read($, changes),
    todos: todos.length > 0 ? todos : found?.todos ?? [],
    tools: fill(await read($, tools), found?.tools).sort((a, b) => b.start - a.start).slice(0, 10),
  }
}
