import type { Block } from './fit'
import { plainWarnings, unloggedNote, unpricedNote } from './notes'
import { summary } from './sessions'
import { type Item, hitOf, priceOf, totalOf, usageTable } from './table'
import { C, between, clip, count, cut, gauge, heading, lineWidth, modelName, pad, pick, sub, text, usd, widthOf } from './text'
import type { Ledger, Line, ModelUsage, Period, Seg } from './types'

// 第二页的用量部分：各时段、每小时、近几天、各模型用了多少。

const PERIODS: [Period, string][] = [['today', '今天'], ['week', '本周'], ['month', '本月']]

function table(ledger: Ledger, width: number): (() => Line[])[] {
  const main: Item[] = [
    { name: '今天', usage: ledger.today, isMain: true }, { name: '昨天', usage: ledger.yesterday }, { name: '本周', usage: ledger.week },
    { name: '本月', usage: ledger.month }, { name: '全部', usage: ledger.all }]
  return [
    () => usageTable('时段', main, width),
    () => usageTable('时段', [main[0]!, main[2]!, main[3]!, main[4]!], width),
    () => usageTable('时段', [main[0]!, main[2]!, main[4]!], width),
    () => usageTable('时段', [main[0]!, main[2]!, main[4]!], width, false),
    () => usageTable('时段', [main[2]!, main[4]!], width, false),
    () => [],
  ]
}

const STEPS = ' ▁▂▃▄▅▆▇█'
/** 竖条小图：values 为 null 表示那时还没有记录或还没到，画成暗点；mark 是要突出的那一格 */
export function bars(values: (number | null)[], height: number, cell: number, color: string, mark: number): Line[] {
  // 每格够宽时留一列空隙，一根根分得清
  const gap = cell >= 4 ? 1 : 0
  const max = Math.max(0, ...values.map(v => v ?? 0))
  return Array.from({ length: height }, (_, row) => {
    const floor = (height - 1 - row) * 8
    const out: Line = []
    values.forEach((v, i) => {
      const isBase = row === height - 1
      const level = v === null || max === 0 || v <= 0 ? 0 : Math.max(1, Math.round((v / max) * height * 8))
      const part = Math.max(0, Math.min(8, level - floor))
      const c = part === 0 ? C.track : i === mark ? C.peach : color
      const t = part > 0 ? STEPS[part]! : isBase ? (v === null ? '·' : '▁') : ' '
      const piece = t.repeat(cell - gap) + ' '.repeat(gap)
      const last = out[out.length - 1]
      if (last && last.c === c) last.t += piece
      else out.push({ t: piece, c })
    })
    return out
  })
}

/** 小图放左边，右边空出来的地方写两三句话；太窄就只留图 */
function beside(chart: Line[], notes: Line[], width: number): Line[] {
  const at = lineWidth(chart[0]!) + 2
  return chart.map((line, i) => {
    const note = notes[i - (chart.length - notes.length)]
    return note && at + lineWidth(note) <= width ? [...line, pad(width - at - lineWidth(note) + 2), ...note] : line
  })
}
const axis = (marks: [number, string][], cell: number, size: number): Line => {
  let out = ''
  for (const [at, label] of marks) out = out.padEnd(at * cell) + label
  return [sub(out.slice(0, size))]
}

function hours(ledger: Ledger, width: number): (() => Line[])[] {
  if (ledger.hours.length !== 24 || totalOf(ledger.today) === 0) return [() => [heading('今天每小时', [], width), [sub('今天还没有用量')]], () => []]
  const now = ledger.offsetMinutes === undefined ? null : Math.floor((((ledger.at / 60_000 + ledger.offsetMinutes) % 1440) + 1440) % 1440 / 60)
  const values = ledger.hours.map((v, i) => (now !== null && i > now ? null : v))
  const peak = ledger.hours.indexOf(Math.max(...ledger.hours))
  const cell = Math.max(1, Math.floor(width / 24))
  const draw = (height: number) => {
    const chart = bars(values, height, cell, C.purple, now ?? -1)
    return [...beside(chart, [[sub('最多 '), text(`${peak} 点`)], [text(count(ledger.hours[peak]!))]].slice(-height), width), axis([[0, '0'], [6, '6'], [12, '12'], [18, '18']], cell, 24 * cell)]
  }
  const right: Line = [sub(`最多 ${peak} 点 ${count(ledger.hours[peak]!)}`)]
  const wide = 24 * cell + 12 > width
  return [
    () => [heading('今天每小时', wide ? right : [], width), ...draw(3)],
    () => [heading('今天每小时', wide ? right : [], width), ...draw(2)],
    () => [heading('今天每小时', right, width), ...bars(values, 1, cell, C.purple, now ?? -1)],
    () => [],
  ]
}

/** 本机时区的“开始有记录”那天，形如 12-23 */
const sinceOf = (ledger: Ledger) => {
  const day = ledger.days.find(d => d.tokens > 0)
  const isAll = ledger.days.length > 0 && ledger.days[0]!.tokens > 0
  if (ledger.since !== null && ledger.offsetMinutes !== undefined) return new Date(ledger.since + ledger.offsetMinutes * 60_000).toISOString().slice(5, 10)
  return day && !isAll ? day.date.slice(5) : null
}

function days(ledger: Ledger, width: number): (() => Line[])[] {
  const all = ledger.days.slice(-30)
  const start = all.findIndex(d => d.tokens > 0)
  if (start < 0) return [() => []]
  // 记录还不满一两周时只画最近 7 或 14 天，免得一大片空白；记录多了自动变回 30 天
  const list = all.length - start <= 7 ? all.slice(-7) : all.length - start <= 14 ? all.slice(-14) : all
  const first = sinceOf(ledger)
  const values = list.map(d => (d.tokens === 0 && first !== null && d.date.slice(5) < first && d.date < list[list.length - 1]!.date ? null : d.tokens))
  const cell = Math.max(1, Math.floor((Math.floor(width / 30) * 30) / list.length))
  const used = list.filter(d => d.tokens > 0)
  const top = used.reduce((a, b) => (b.tokens > a.tokens ? b : a))
  const mean = [sub(`日均 ${count(used.reduce((n, d) => n + d.tokens, 0) / used.length)}`)]
  // 每天的数据里看不出哪天缺单价，只能整体标一次
  const cost: Line = used.some(d => d.usd === null) ? [] : [sub(` · ${usd(used.reduce((n, d) => n + d.usd!, 0) / used.length)}`)]
  const flag: Line = ledger.all.unpriced.length > 0 && cost.length > 0 ? [{ t: ' 不完整', c: C.orange }] : []
  const right: Line = lineWidth([...mean, ...cost, ...flag]) + 15 <= width ? [...mean, ...cost, ...flag] : mean
  const draw = (height: number) => [
    ...beside(bars(values, height, cell, C.cyan, list.length - 1), [[sub('最多 '), text(top.date.slice(5))], [text(count(top.tokens))]].slice(-height), width),
    cell >= 4 ? list.map((d, i): Seg => sub(i === list.length - 1 ? '今天' : d.date.slice(8).padEnd(cell))) : between([sub(list[0]!.date.slice(5)), pad(list.length * cell - 9), sub('今天')], [], width)]
  const title = `最近 ${list.length} 天`
  return [
    () => [heading(title, right, width), ...draw(3)],
    () => [heading(title, right, width), ...draw(2)],
    () => [heading(title, right, width), ...bars(values, 1, cell, C.cyan, list.length - 1)],
    () => [],
  ]
}

function models(ledger: Ledger, period: Period, width: number): (() => Line[])[] {
  const list = [...ledger.models[period]].filter(m => totalOf(m) > 0)
  const isByPrice = list.length > 0 && list.every(m => m.usd !== null && m.unpriced.length === 0)
  const of = (m: ModelUsage) => (isByPrice ? m.usd! : totalOf(m))
  list.sort((a, b) => of(b) - of(a))
  const total = Math.max(1e-9, list.reduce((n, m) => n + of(m), 0))
  // 三个时段可以点着切换
  const tabs: Line = PERIODS.flatMap(([id, name], i): Line => [...(i > 0 && width >= 34 ? [pad(1)] : []), id === period ? { t: ` ${name} `, c: C.text, bg: C.chip, b: true, k: `period:${id}` } : { t: ` ${name} `, c: C.sub, k: `period:${id}` }])
  const title = () => heading('按模型', tabs, width)
  const row = (m: ModelUsage, isLong: boolean): Line[] => {
    const share = (of(m) / total) * 100
    const right: Line = [text(count(totalOf(m))), { t: priceOf(m).padStart(8), c: m.usd === null ? C.sub : C.peach }]
    const name = cut(modelName(m.model), width - lineWidth(right) - 7)
    const head = between([text(name), sub(` ${share > 0 && share < 1 ? '<1' : Math.round(share)}%`)], right, width)
    if (!isLong) return [head]
    const facts = `命中 ${hitOf(m)}${m.tps === null ? '' : ` · ${Math.round(m.tps)} Token/秒`}`
    const size = width - widthOf(facts) - 2
    return [head, size >= 8 ? [...gauge(share, size, C.purple), pad(2), sub(facts)] : [sub(facts)]]
  }
  const draw = (most: number, isLong: boolean) => (): Line[] => {
    if (list.length === 0) return [title(), [sub('这段时间没有用量')]]
    const shown = list.slice(0, list.length === most + 1 ? most + 1 : most)
    const rest = list.slice(shown.length)
    // 各模型加起来应等于上面那一段的总量；对不上就明说差多少
    const lost = totalOf(ledger[period]) - list.reduce((n, m) => n + totalOf(m), 0)
    return [title(), ...shown.flatMap(m => row(m, isLong)), ...(lost > 0 ? [[sub(`没归到模型的 ${count(lost)}`)]] : []), ...(rest.length > 0 ? [[sub(`另有 ${rest.length} 个模型 ${count(rest.reduce((n, m) => n + totalOf(m), 0))}`)]] : [])]
  }
  return [draw(5, true), draw(3, true), draw(3, false), draw(1, false), () => []]
}

function foot(ledger: Ledger, width: number): (() => Line[])[] {
  const since = sinceOf(ledger)
  const from = since === null ? null : `${since} 起有记录`
  const unlogged = (): Line[] => { const t = unloggedNote(ledger); return t ? [[sub(cut(width < 40 ? t.replace('后台请求', '').replace('，未计入', '') : t, width))]] : [] }
  const lines = (): Line[] => {
    const note = unpricedNote([ledger.all], width)
    return [
      ...unlogged(),
      ...(note.length > 0 ? [note] : []),
      ...plainWarnings(ledger).slice(0, 2).map((w): Line => [{ t: cut(`! ${w}`, width), c: C.orange }]),
      ...(from ? [clip([sub(`${from}，更早的没算`)], width)] : []),
      [sub(cut(width < 38 ? '参考价是折算的，不是实扣' : '参考价按官方单价折算，不是实际扣费', width))],
    ]
  }
  return [lines, () => [...unlogged(), ...(from ? [clip([sub(`${from}，更早的没算`)], width)] : [])], () => (from ? [clip([sub(`${from}，更早的没算`)], width)] : []), () => []]
}

/** 第二页除对话清单外的块；清单在 board.ts 里按剩下的行数放进 list 那一格 */
export function overviewBlocks(ledger: Ledger, period: Period, width: number, list: Line[]): { blocks: Block[]; steps: string[] } {
  return {
    blocks: [
      { id: 'summary', variants: summary(ledger, width) },
      { id: 'list', variants: [() => list] },
      { id: 'table', variants: table(ledger, width) },
      { id: 'hours', variants: hours(ledger, width) },
      { id: 'days', variants: days(ledger, width) },
      { id: 'models', variants: models(ledger, period, width) },
      { id: 'foot', variants: foot(ledger, width) },
    ],
    steps: ['hours', 'days', 'models', 'foot', 'models', 'table', 'gap', 'days', 'hours', 'models', 'table', 'summary', 'foot', 'hours', 'days', 'models', 'foot', 'table', 'summary', 'table', 'table', 'summary'],
  }
}
