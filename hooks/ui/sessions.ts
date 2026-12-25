import { hitOf, priceLine, priceOf, totalOf } from './table'
import { C, ago, between, bold, clip, count, cut, heading, join, lineWidth, modelName, pad, pick, stacked, sub, text } from './text'
import type { Ledger, Line, SessionRow, SessionState } from './types'

// 第二页“全部对话”的总数和对话清单：谁在干活、谁在烧额度。

const GROUPS: { state: SessionState; name: string; icon: string; color: string }[] = [
  { state: 'working', name: '在干活', icon: '●', color: C.green },
  { state: 'waiting', name: '等你处理', icon: '●', color: C.orange },
  { state: 'idle', name: '空闲', icon: '○', color: C.sub },
  { state: 'closed', name: '已关闭', icon: '·', color: C.sub },
]
const RANK = [C.purple, C.cyan, C.peach]

/** 今日占比：每个对话都有参考价就按钱算（缓存读取很便宜，按钱更接近真实消耗），否则按总量 */
function shares(ledger: Ledger) {
  const isByPrice = ledger.today.usd !== null && ledger.today.usd > 0 && ledger.sessions.every(s => totalOf(s.today) === 0 || (s.today.usd !== null && s.today.unpriced.length === 0))
  const of = (s: SessionRow) => (isByPrice ? s.today.usd ?? 0 : totalOf(s.today))
  // 分支对话会重复带上旧记录，各对话加起来可能比全局多，分母取大的
  const total = Math.max(isByPrice ? ledger.today.usd! : totalOf(ledger.today), ledger.sessions.reduce((n, s) => n + of(s), 0))
  return { isByPrice, of: (s: SessionRow) => (total > 0 ? (of(s) / total) * 100 : 0) }
}
const percent = (x: number) => (x > 0 && x < 1 ? '<1%' : `${Math.round(x)}%`)
const titleOf = (s: SessionRow) => s.title || '（没有标题）'

export function summary(ledger: Ledger, width: number): (() => Line[])[] {
  const n = (state: SessionState) => ledger.sessions.filter(s => s.state === state).length
  const share = shares(ledger)
  const ranked = [...ledger.sessions].map(s => ({ s, value: share.of(s) })).filter(x => x.value > 0).sort((a, b) => b.value - a.value)
  const agents = ledger.sessions.reduce((sum, s) => sum + s.agentsRunning, 0)
  const who = (): Line => {
    const parts: Line[] = [
      n('working') > 0 ? [bold(`${n('working')} 个在干活`, C.green)] : [bold('没有对话在干活', C.sub)],
      n('waiting') > 0 ? [bold(`${n('waiting')} 个等你处理`, C.orange)] : [],
      agents > 0 ? [sub(`${agents} 个子代理`)] : [],
    ]
    return join(parts, width)
  }
  const today = (): Line => pick([
    [[sub('今日 '), text(`${count(totalOf(ledger.today))} Token`)], priceLine(ledger.today)],
    [[sub('今日 '), text(count(totalOf(ledger.today)))], priceLine(ledger.today)],
    [priceLine(ledger.today)]], width)
  const top3 = ranked.slice(0, 3)
  const rest = 100 - top3.reduce((sum, x) => sum + x.value, 0)
  const bar = (): Line[] => (top3.length === 0 ? [] : [stacked([...top3.map((x, i) => ({ value: x.value, color: RANK[i]! })), { value: Math.max(0, rest), color: C.line }], 100, width)])
  const first = (): Line[] => {
    const x = top3[0]
    if (!x) return [[sub('今天还没有用量')]]
    const tail = ` 用了今日的 ${percent(x.value)}`
    return [[{ t: '■ ', c: RANK[0] }, text(cut(titleOf(x.s), width - 2 - lineWidth([sub(tail)]))), sub(tail)]]
  }
  return [
    () => [who(), today(), ...bar(), ...first()],
    () => [who(), today(), ...bar()],
    () => [who(), today()],
    () => [pick([[who(), [bold(priceOf(ledger.today), C.peach)]]], width)],
  ]
}

type Mode = { isLong: boolean; hasTitles: boolean; hasGaps: boolean }
const MODES: Mode[] = [
  { isLong: true, hasTitles: true, hasGaps: true },
  { isLong: true, hasTitles: true, hasGaps: false },
  { isLong: false, hasTitles: true, hasGaps: false },
  { isLong: false, hasTitles: false, hasGaps: false },
]

/** 对话清单：给多少行用多少行。放不下时先压掉空行和已关闭的，再把每个对话压成一行 */
export function sessionList(ledger: Ledger, now: number, width: number, rows: number, openId: string | null, skip: number): { lines: Line[]; maxSkip: number } {
  if (rows <= 0) return { lines: [], maxSkip: 0 }
  if (ledger.sessions.length === 0) return { lines: [[sub('还没有对话记录')]], maxSkip: 0 }
  const share = shares(ledger)
  const ranks = new Map([...ledger.sessions].filter(s => share.of(s) > 0).sort((a, b) => share.of(b) - share.of(a)).slice(0, 3).map((s, i) => [s.id, RANK[i]!]))
  const sorted = GROUPS.flatMap(g => ledger.sessions.filter(s => s.state === g.state).sort((a, b) => (g.state === 'closed' ? b.lastAt - a.lastAt : share.of(b) - share.of(a) || b.lastAt - a.lastAt)))
  const maxSkip = Math.max(0, sorted.length - 1)
  const list = sorted.slice(Math.min(skip, maxSkip))

  const entry = (s: SessionRow, mode: Mode): Line[] => {
    const g = GROUPS.find(x => x.state === s.state)!
    const isOnline = s.state !== 'closed'
    const isOpen = s.id === openId
    const k = `session:${s.id}`
    const used = totalOf(s.today)
    const right: Line = used > 0 ? [sub(count(used)), { t: percent(share.of(s)).padStart(5), c: ranks.get(s.id) ?? C.text, b: true, k }] : [sub(isOnline ? '今日没用' : ago(now - s.lastAt))]
    const self: Line = s.isSelf && width >= 40 ? [{ t: ' 本窗口', c: C.purple }] : []
    const room = width - 2 - lineWidth(self) - lineWidth(right) - 1
    const head = between([{ t: `${g.icon} `, c: g.color }, { t: cut(titleOf(s), room), c: s.isSelf && width < 40 ? C.purple : isOnline ? C.text : C.sub, b: isOnline && s.state !== 'idle' }, ...self], right, width).map(x => ({ ...x, k }))
    const out: Line[] = [head]
    const ctx: Line = s.context && s.context.limit > 0 ? ((p: number): Line => [sub('上下文 '), { t: `${p}%`, c: p >= 85 ? C.red : p >= 70 ? C.orange : C.sub }])(Math.min(100, Math.round((s.context.tokens / s.context.limit) * 100))) : []
    const about = (): Line => {
      const price: Line = used > 0 ? [sub(priceOf(s.today))] : []
      const left = join([[sub(cut(s.project || '未知项目', width < 40 ? 8 : 16))], ctx, s.agentsRunning > 0 ? [{ t: `${s.agentsRunning}代理`, c: C.orange }] : s.state === 'working' ? [] : [sub(ago(now - s.lastAt))]], width - 3 - lineWidth(price))
      return between([pad(2), ...left], price, width)
    }
    if (isOpen || (mode.isLong && isOnline)) out.push(about())
    if (isOpen) {
      out.push(clip([sub(`  累计 ${count(totalOf(s.total))} · 参考价 ${priceOf(s.total)} · 命中 ${hitOf(s.total)}`)], width))
      out.push(clip([sub(`  ${modelName(s.model)} · 请求 ${count(s.total.requests)} 次`)], width))
      out.push([sub(`  ${cut(s.cwd, width - 2)}`)])
    }
    return out
  }

  const draw = (mode: Mode, items: SessionRow[]): Line[] => {
    const out: Line[] = []
    for (const g of GROUPS) {
      const inGroup = items.filter(s => s.state === g.state)
      if (inGroup.length === 0) continue
      if (mode.hasGaps && out.length > 0) out.push([])
      const all = ledger.sessions.filter(s => s.state === g.state).length
      if (mode.hasTitles) out.push(heading(`${g.name} ${all}`, out.length === 0 && items.some(s => totalOf(s.today) > 0) ? [sub(mode.isLong && width >= 40 ? '今日用量和参考价  占比' : '今日用量  占比')] : [], width))
      for (const s of inGroup) out.push(...entry(s, mode))
    }
    return out
  }
  const more = (n: number): Line => clip([sub(`另有 ${n} 个对话，滚轮往下看`)], width)
  const online = list.filter(s => s.state !== 'closed').length
  for (const mode of MODES) {
    const all = draw(mode, list)
    if (all.length <= rows) return { lines: all, maxSkip: skip > 0 ? maxSkip : 0 }
    // 在线的都能列出来，就只省略后面已关闭的；否则换更紧的排法
    if (mode !== MODES[MODES.length - 1] && online > 0 && draw(mode, list.slice(0, online)).length + (mode.isLong ? 3 : 1) > rows) continue
    if (mode.hasGaps) continue
    for (let n = list.length - 1; n > 0; n--) {
      const lines = draw(mode, list.slice(0, n))
      if (lines.length < rows) return { lines: [...lines, more(list.length - n)], maxSkip }
    }
  }
  return { lines: [more(list.length)].slice(0, rows), maxSkip }
}
