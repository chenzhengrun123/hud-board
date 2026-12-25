import type { Block } from './fit'
import { selfSpend, unpricedNote } from './notes'
import { type Item, priceOf, usageTable } from './table'
import { C, between, bold, clean, clip, count, cut, cutPath, gauge, heading, join, lineWidth, modelName, pad, pick, span, stacked, sub, text, took } from './text'
import type { Agent, Change, Changes, Job, Ledger, Line, Live, Seg } from './types'

// 第一页“本对话”：先回答还能聊多久。

const KINDS: Record<string, [string, string]> = {
  messages: ['对话', C.purple], system_tools: ['工具', C.cyan], system_prompt: ['系统', '#a0a0a0'], skills: ['技能', C.peach],
  memory_files: ['记忆', C.green], mcp_tools: ['MCP', C.orange], mcp_instructions: ['外接', C.orange], custom_agents: ['代理', C.red],
}
const STATE: Record<Live['state'], Seg> = { working: { t: '● 工作中', c: C.green }, waiting: { t: '● 等你处理', c: C.orange }, idle: { t: '○ 空闲', c: C.sub } }

function top(live: Live, ledger: Ledger | null, now: number, width: number): (() => Line[])[] {
  const state = STATE[live.state]
  const head = () => between([bold(cut(live.title || '新对话', width - lineWidth([state]) - 2))], [state], width)
  const speed = ledger?.self?.models.find(x => x.model === live.model)?.tps ?? null
  const about = () => {
    const model: Line = [{ t: modelName(live.model), c: C.purple }]
    const fast: Line = speed === null ? [] : [sub(`${Math.round(speed)} Token/秒`)]
    const age: Line = [sub(`已开 ${span(now - live.startedAt)}`)]
    return pick([[join([model, fast], width), age], [model, age]], width)
  }
  const branch = (): Line[] => {
    const b = live.branch
    if (!b) return []
    // 这是整个仓库的，不是本对话改的；本对话的看“本轮改动”
    const change: Line = b.added + b.removed > 0
      ? [sub('仓库未提交 '), { t: `+${count(b.added)}`, c: C.green }, { t: ` -${count(b.removed)}`, c: C.red }] : [sub(b.isDirty ? '仓库有未提交' : '仓库都已提交')]
    return [pick([[[sub('分支 '), text(cut(b.name, Math.max(6, width - lineWidth(change) - 7)))], change]], width)]
  }
  return [() => [head(), about(), ...branch()], () => [head(), about()], () => [head()], () => []]
}

function context(live: Live, ledger: Ledger | null, now: number, width: number): (() => Line[])[] {
  const x = live.context
  if (!x) return [() => [heading('上下文', [], width), [sub('收到下一次回复后显示')]], () => [clip([sub('上下文：收到下一次回复后显示')], width)]]
  const times = ledger?.self?.compactions ?? 0
  const left = Math.max(0, x.limit - x.tokens)
  // 没到上限就不写 100%，免得和“还能聊”打架
  const percent = x.limit <= 0 ? 0 : left === 0 ? 100 : Math.min(99, Math.round((x.tokens / x.limit) * 100))
  const color = percent >= 85 ? C.red : percent >= 70 ? C.orange : C.green
  const turns = x.perTurn !== null && x.perTurn > 0 ? Math.floor(left / x.perTurn) : null
  const end = x.isCompactPoint ? '自动压缩' : '装满'
  const isNear = left < 1000 || turns === 0
  const say = (): Line => {
    const main = bold(isNear ? `马上就要${end}` : turns === null ? `还能再用 ${count(left)}` : turns > 99 ? '还能聊 99 轮以上' : `还能聊约 ${turns} 轮`, color)
    const rest = turns === null || isNear ? [] : [sub(`剩 ${count(left)}`)]
    return pick([[isNear ? [main] : [main, sub(`  之后${end}`)], rest], [[main], rest], [[main]]], width)
  }
  const used = (): Line => pick([
    [[text(`已用 ${percent}%`), sub(`  ${count(x.tokens)} / ${count(x.limit)}`)], x.isCompactPoint ? [sub(`窗口 ${count(x.window)}`)] : []],
    [[text(`已用 ${percent}%`), sub(`  ${count(x.tokens)} / ${count(x.limit)}`)]]], width)
  const parts = x.categories.filter(c => c.tokens > 0).map(c => ({ value: c.tokens, name: KINDS[c.id]?.[0] ?? c.name, color: KINDS[c.id]?.[1] ?? C.sub }))
  const bar = () => (parts.length > 0 ? stacked(parts, percent, width) : gauge(percent, width, color))
  const legend = (): Line[] => (parts.length === 0 ? [] : [join(parts.map(p => [{ t: '■ ', c: p.color }, sub(`${cut(p.name, 12)} ${count(p.value)}`)]), width, '  ')])
  const cache = (): Line[] => {
    if (live.cacheUntil === null) return []
    const rest = live.cacheUntil - now
    return [clip([rest > 0 ? { t: `提示缓存 ${span(rest)}后过期`, c: rest < 5 * 60_000 ? C.orange : C.sub } : { t: '提示缓存已过期，下一条会贵一些', c: C.orange }], width)]
  }
  const title = () => heading('上下文', times > 0 ? [sub(`压缩过 ${times} 次`)] : [], width)
  return [
    () => [title(), say(), bar(), used(), ...legend(), ...cache()],
    () => [title(), say(), bar(), used(), ...cache()],
    () => [title(), say(), bar(), used()],
    () => [say(), bar(), used()],
    () => [say(), bar()],
    () => [pick([[[sub('上下文 '), text(`${percent}%  `), ...say().slice(0, 1)]]], width)],
  ]
}

/** 正在跑的叫“本轮”，跑完了叫“上一轮” */
const turnName = (live: Live | null) => (live && live.state !== 'idle' ? '本轮' : '上一轮')

function usage(live: Live | null, ledger: Ledger | null, width: number): (() => Line[])[] {
  const s = ledger?.self
  if (!s) return [() => [heading('用量', [], width), [sub(ledger ? '这个对话还没有用量记录' : '正在统计…')]], () => [clip([sub(ledger ? '用量：还没有记录' : '用量：正在统计…')], width)]]
  const turn: Item = { name: turnName(live), usage: s.turn }
  const all: Item = { name: '合计', usage: s.total, isMain: true }
  const main: Item = { name: '主对话', usage: s.main }
  const agents: Item = { name: '子代理', usage: s.agents }
  const money = selfSpend(ledger!)!
  const spend = pick([[[sub('本对话花费 '), ...money.value.map((x, i) => (i === 0 ? bold(x.t, C.peach) : x))], money.tail ? [sub(money.tail)] : []], [[sub('花费 '), ...money.value], money.tail ? [sub(money.tail)] : []], [[sub('本对话花费 '), ...money.value]]], width)
  const note = unpricedNote([s.total], width)
  const notes: Line[] = [spend, ...(note.length > 0 ? [note] : [])]
  const [today, week] = [priceOf(ledger!.today), priceOf(ledger!.week)]
  const others = pick([[[sub('所有对话 今日 '), text(today), sub(' · 本周 '), text(week)]], [[sub('全部 今日 '), text(today), sub(' 本周 '), text(week)]], [[sub('全部今日 '), text(today)]]], width)
  return [
    () => [...usageTable('用量', [turn, main, agents, all], width), ...notes, others],
    () => [...usageTable('用量', [turn, all], width), ...notes, others],
    () => [...usageTable('用量', [turn, all], width), spend],
    () => usageTable('用量', [turn, all], width),
    () => usageTable('用量', [turn, all], width, false),
    () => usageTable('用量', [all], width, false),
    () => [],
  ]
}

const isBusy = (a: Agent) => a.status === 'running' || a.status === 'pending' || a.status === 'waiting'

function workers(agents: Agent[], jobs: Job[], now: number, width: number): (() => Line[])[] {
  if (agents.length + jobs.length === 0) return [() => [heading('子代理', [sub('暂无')], width)], () => []]
  const busy = agents.filter(isBusy)
  const over = agents.filter(a => !isBusy(a))
  const running = busy.length + jobs.length
  const title = agents.length > 0 ? '子代理' : '后台任务'
  // 子代理和后台命令分开数
  const state: Line = busy.length > 0 ? [{ t: `${busy.length} 个在跑`, c: C.orange }] : [sub('都已结束')]
  const sum: Line = jobs.length === 0 ? state : agents.length === 0 ? [{ t: `${jobs.length} 个在跑`, c: C.orange }] : [...state, sub(' · '), { t: `后台命令 ${jobs.length} 个`, c: C.cyan }]
  const draw = (limit: number, isLong: boolean): Line[] => {
    // 只差一个时直接列出来，不占一行写“另有 1 个”
    const most = busy.length === limit + 1 ? limit + 1 : limit
    const shown = [...busy.slice(-most), ...over.slice(-Math.max(busy.length === 0 ? 1 : 0, most - busy.length)).reverse()].slice(0, most)
    const rows: Line[] = []
    for (const a of shown) {
      const time = isBusy(a) ? took(now - a.start) : a.status === 'killed' ? '已停止' : a.end === null ? '' : took(a.end - a.start)
      const icon: Seg = isBusy(a) ? { t: '◐ ', c: C.orange } : a.status === 'failed' ? { t: '✗ ', c: C.red } : a.status === 'killed' ? { t: '■ ', c: C.sub } : { t: '✓ ', c: C.green }
      const what = a.text || a.type
      rows.push(between([icon, { t: cut(what, width - 4 - lineWidth([sub(time)])), c: isBusy(a) ? C.text : C.sub }], [sub(time)], width))
      if (!isLong || !isBusy(a)) continue
      const facts = [a.label !== a.text ? a.label : '', a.tokens > 0 ? `${count(a.tokens)} Token` : '', a.model ? modelName(a.model) : ''].filter(Boolean)
      rows.push([pad(2), ...join((facts.length > 0 ? facts : ['正在启动']).map(t => [sub(clean(t))]), width - 2)])
    }
    const hidden = busy.length - shown.filter(isBusy).length
    if (hidden > 0) rows.push([pad(2), sub(`另有 ${hidden} 个在跑`)])
    for (const job of jobs.slice(0, Math.max(1, Math.min(3, most)))) rows.push([{ t: '❯ ', c: C.cyan }, { t: cut(job.text, width - 7), c: C.text }, sub(' 后台')])
    return rows
  }
  const line = (): Line[] => {
    const now1 = busy[busy.length - 1]
    return [pick([[[bold(title), pad(1), ...sum, ...(now1 ? [sub(`  ${cut(now1.text || now1.type, Math.max(4, width - 18))}`)] : [])]], [[bold(title), pad(1), ...sum]]], width)]
  }
  return [
    () => [heading(title, sum, width), ...draw(5, true)],
    () => [heading(title, sum, width), ...draw(4, false)],
    () => [heading(title, sum, width), ...draw(2, false)],
    line,
    () => (running > 0 ? line() : []),
  ]
}

// —— 本轮改动：行的写法沿用 hud-board-dev 的“本轮改动”模块 ——
const KIND: Record<Change['kind'], Seg> = { new: { t: '新 ', c: C.green }, edit: { t: '改 ', c: C.sub }, delete: { t: '删 ', c: C.red } }
const BY: Record<Change['by'], Seg> = { main: { t: '' }, agent: { t: '◆ ', c: C.purple }, command: { t: '❯ ', c: C.cyan } }
const UNSEEN: Partial<Record<Changes['commands'], string>> = {
  pending: '命令改的文件正在核对', nogit: '命令改的看不到（不是 git 项目）', slow: '命令改的没统计（仓库太大）', late: '命令改的没统计（没赶上记录）', failed: '命令改的没统计（对比出错）',
}
function delta(added: number | null, removed: number | null, isRough: boolean): Line {
  if (added === null || removed === null) return [sub('行数未知')]
  if (added + removed === 0) return [sub(isRough ? '行数未知' : '空文件')]
  const parts: Line = [...(added > 0 ? [{ t: `+${count(added)}`, c: C.green }] : []), ...(removed > 0 ? [{ t: `-${count(removed)}`, c: C.red }] : [])]
  return [...(isRough ? [sub('约')] : []), ...parts.flatMap((s, i) => (i > 0 ? [pad(1), s] : [s]))]
}
function changes(x: Changes | null, isRunning: boolean, width: number): (() => Line[])[] {
  const none = (name: string, why: string) => [() => [heading(name, [sub(why)], width)], () => []]
  if (!x) return none('本轮改动', '还没有记录')
  const title = x.isOld ? '上次改动' : isRunning ? '本轮改动' : '上一轮改动'
  if (x.total === 0) {
    const unseen = UNSEEN[x.commands]
    return unseen ? [() => [heading(title, [], width), [sub(cut(unseen, width))]], () => []] : none(title, '没有改文件')
  }
  const sum = delta(x.added, x.removed, x.isRough)
  const row = (f: Change): Line => {
    const numbers = delta(f.added, f.removed, f.isRough)
    const left: Line = [KIND[f.kind], ...(f.by === 'main' ? [] : [BY[f.by]])]
    left.push({ t: cutPath(f.path, width - lineWidth(left) - lineWidth(numbers) - 1), c: x.isOld ? C.sub : C.text })
    return between(left, numbers, width)
  }
  const notes = (): Line[] => {
    const marks = new Set(x.files.map(f => f.by))
    const legend: Line = marks.has('agent') ? [BY.agent, sub('子代理  ')] : []
    if (x.commands === 'checked') legend.push(...(marks.has('command') ? [BY.command, sub(width < 38 ? '命令（不全）' : '命令等（git 对比，不全）')] : [sub('命令按 git 对比，不全')]))
    const unseen = UNSEEN[x.commands]
    return [...(x.isOld ? [[sub('本轮还没有改动记录')]] : []), ...(legend.length > 0 ? [clip(legend, width)] : []), ...(unseen ? [[{ t: cut(unseen, width), c: x.commands === 'pending' ? C.sub : C.orange }]] : [])]
  }
  const list = (most: number) => (): Line[] => {
    const files = x.files.slice(0, x.total === most + 1 ? most + 1 : most)
    const more = x.total - files.length
    return [
      heading(title, [sub(`${x.commands === 'none' || x.commands === 'checked' ? '' : '至少 '}${x.total} 个 `), ...sum], width),
      ...files.map(row), ...(more > 0 ? [[sub(`另有 ${more} 个文件`)]] : []), ...(most >= 3 ? notes() : []),
    ]
  }
  const line = () => [pick([[[bold(title), sub(` ${x.total} 个文件`)], sum], [[bold(title), sub(` ${x.total} 个文件`)]]], width)]
  return x.isOld ? [list(3), line, () => []] : [list(6), list(3), list(1), line, () => []]
}

function activity(live: Live, width: number): (() => Line[])[] {
  const done = live.todos.filter(t => t.status === 'completed').length
  const hasTodo = live.todos.length > 0 && done < live.todos.length
  const current = live.todos.find(t => t.status === 'in_progress')
  if (!hasTodo && live.tools.length === 0) return [() => [heading('动态', [sub('还没有动作')], width)], () => []]
  const title = () => heading('动态', hasTodo ? [sub('待办 '), { t: `${done}/${live.todos.length}`, c: C.green, b: true }] : [], width)
  const todo = (): Line[] => (hasTodo && current ? [[{ t: '▸ ', c: C.orange }, text(cut(current.text, width - 2))]] : [])
  const tools = (most: number): Line[] => live.tools.slice(0, most).map(tool => {
    const time = tool.end === null ? '进行中' : took(tool.end - tool.start)
    const icon: Seg = tool.status === 'running' ? { t: '◐ ', c: C.orange } : tool.status === 'error' ? { t: '✗ ', c: C.red } : { t: '✓ ', c: C.green }
    const name = cut(tool.name.replace(/^mcp__/, ''), 12)
    const target = /^(Read|Write|Edit|NotebookEdit)$/.test(tool.name) ? tool.target.split(/[\\/]/).pop()! : tool.target
    const left: Line = [icon, text(name), pad(1)]
    left.push(sub(cut(target, width - lineWidth(left) - lineWidth([sub(time)]) - 1)))
    return between(left, [sub(time)], width)
  })
  const line = (): Line[] => (hasTodo ? [pick([[[bold('待办'), { t: ` ${done}/${live.todos.length} `, c: C.green }, text(cut(current?.text ?? '', Math.max(4, width - 12)))]]], width)] : [])
  return [
    ...[8, 5, 3, 1].map(n => () => [title(), ...todo(), ...tools(n)]),
    () => (hasTodo && current ? [title(), ...todo()] : []),
    line,
    () => [],
  ]
}

export function selfBlocks(live: Live | null, ledger: Ledger | null, now: number, width: number): { blocks: Block[]; steps: string[] } {
  if (!live) return { blocks: [{ id: 'usage', variants: usage(live, ledger, width) }, { id: 'top', variants: [() => [clip([sub('正在读取这个对话…')], width)]] }], steps: ['usage', 'gap'] }
  return {
    blocks: [
      { id: 'top', variants: top(live, ledger, now, width) },
      { id: 'context', variants: context(live, ledger, now, width) },
      { id: 'usage', variants: usage(live, ledger, width) },
      { id: 'workers', variants: workers(live.agents, live.jobs, now, width) },
      { id: 'changes', variants: changes(live.changes, live.state !== 'idle', width) },
      { id: 'activity', variants: activity(live, width) },
    ],
    // 先收不要紧的，最后才动“还能聊多久”
    steps: [
      'activity', 'activity', 'workers', 'changes', 'top', 'activity', 'context', 'gap', 'usage', 'workers', 'changes', 'activity', 'context', 'quota',
      'activity', 'top', 'usage', 'changes', 'workers', 'quota', 'context', 'activity', 'usage', 'usage', 'usage', 'activity', 'changes', 'context', 'top', 'workers', 'quota', 'usage', 'context',
    ],
  }
}
