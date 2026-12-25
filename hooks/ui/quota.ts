import { C, ago, bold, clip, clockAt, gauge, heading, lineWidth, pad, pick, span, sub, text } from './text'
import type { Limit, Line } from './types'

// 额度：照 AGY-Context 的做法，把“用掉多少”和“时间过了多少”放在一起比。

const HOUR = 3_600_000
const NAMES: Record<string, [string, string]> = {
  five_hour: ['5 小时', '5小时'], seven_day: ['7 天', '7天'],
  seven_day_opus: ['7 天 Opus', '7天Opus'], seven_day_sonnet: ['7 天 Sonnet', '7天Sonnet'], spend_limit: ['花费上限', '花费'],
}
const lengthOf = (kind: string) => (kind.startsWith('five_hour') ? 5 * HOUR : kind.startsWith('seven_day') ? 168 * HOUR : null)
/** 读数隔这么久就要提醒：别的地方可能又用了 */
export const STALE = 30 * 60_000
/** 隔了一整个 5 小时窗口，就不再拿它算快慢和倒计时，免得旧数看着像现在的 */
const TOO_OLD = 5 * HOUR

/** 窗口至少过这么久才下“会不会提前用完”的结论，免得被短时猛用带偏 */
const ENOUGH = (kind: string) => (kind.startsWith('five_hour') ? HOUR / 3 : 24 * HOUR)

export type Quota = {
  kind: string
  name: string
  shortName: string
  /** missing 没有读数，reset 读数之后已经重置过 */
  state: 'ok' | 'missing' | 'reset'
  /** 已用百分之几 */
  percent: number
  /** 读数那一刻窗口时间过了百分之几；窗口长度未知时为 null */
  elapsed: number | null
  /** elapsed − percent：正数是宽裕，负数是用快了 */
  spare: number | null
  /** good 撑得到重置；bad 会提前用完或已经快没了；unsure 说不准（刚开始、读数旧、差距比取整误差还小） */
  verdict: 'good' | 'bad' | 'unsure'
  word: string
  color: string
  /** 离重置还有多久 */
  left: number | null
  /** 几点重置，按电脑本机时区；不知道时区或读数太旧为空 */
  resetClock: string
  /** 读数太旧，重置时间也不显示了 */
  isOld: boolean
  /** 照窗口开始以来的平均速度，到重置时会用到百分之几 */
  final: number | null
  /** 照此速度会比重置早多久用完；撑得到或说不准为 null */
  early: number | null
  seenAt: number
}

export function readQuota(limit: Limit, now: number, offsetMinutes?: number): Quota {
  const [name, shortName] = NAMES[limit.kind] ?? [limit.kind.replace(/_/g, ' '), limit.kind.replace(/_/g, ' ')]
  const percent = Math.max(0, Math.round(limit.percent))
  // 说不准快慢时只按用掉多少给颜色，不用绿色
  const base: Quota = { kind: limit.kind, name, shortName, state: 'ok', percent, elapsed: null, spare: null, verdict: 'unsure', word: '', color: percent >= 75 ? C.orange : C.text, left: null, resetClock: '', isOld: false, final: null, early: null, seenAt: limit.seenAt }
  if (limit.expired || (limit.resetsAt !== null && limit.resetsAt <= now)) return { ...base, state: 'reset', percent: 0, color: C.text }
  if (now - limit.seenAt >= TOO_OLD) return { ...base, isOld: true, word: percent >= 100 ? '已用完' : '旧读数', color: percent >= 90 ? C.red : base.color }
  const left = limit.resetsAt === null ? null : limit.resetsAt - now
  if (limit.resetsAt !== null && offsetMinutes !== undefined) base.resetClock = clockAt(limit.resetsAt, now, offsetMinutes)
  if (percent >= 100) return { ...base, left, verdict: 'bad', word: '已用完', color: C.red }
  // 用到九成，不管快慢、读数新旧都要提醒
  const low = percent >= 90 ? { verdict: 'bad' as const, word: '快用完', color: C.red } : null
  const length = lengthOf(limit.kind)
  if (limit.resetsAt === null || left === null || length === null) return { ...base, left, ...low }
  // 用量和时间必须取同一时刻：按读数那一刻的时间进度来比
  const past = Math.max(0, Math.min(length, length - (limit.resetsAt - Math.min(now, limit.seenAt))))
  const elapsed = (past / length) * 100
  const known = { ...base, left, elapsed }
  if (now - limit.seenAt >= STALE) return { ...known, word: '旧读数', ...low }
  if (past < ENOUGH(limit.kind)) return { ...known, word: '刚开始', ...low }
  const spare = Math.round(elapsed) - percent
  const final = Math.round((percent / elapsed) * 100)
  // 百分比是取整过的，差距在半个百分点以内就不下结论
  if (Math.abs(elapsed - percent) <= 0.5) return { ...known, spare, final, word: '持平', ...low }
  if (percent > elapsed) return { ...known, spare, final, early: length - (past / percent) * 100, verdict: 'bad', word: low ? low.word : spare < -20 ? '透支' : '偏快', color: low || spare < -20 ? C.red : C.orange }
  return { ...known, spare, final, verdict: 'good', word: spare >= 10 ? '宽裕' : '均衡', color: C.green, ...low }
}

/** 几处来的读数按种类取最新的一次，5 小时和 7 天排前面；有一个缺了也留位置 */
export function readQuotas(sources: Limit[][], now: number, offsetMinutes?: number): Quota[] {
  const newest = new Map<string, Limit>()
  for (const one of sources.flat()) if ((newest.get(one.kind)?.seenAt ?? -1) < one.seenAt) newest.set(one.kind, one)
  if (newest.size === 0) return []
  const kinds = ['five_hour', 'seven_day', ...[...newest.keys()].filter(x => x !== 'five_hour' && x !== 'seven_day').sort()]
  const seenAt = Math.max(...[...newest.values()].map(x => x.seenAt))
  return kinds.map(kind => {
    const limit = newest.get(kind)
    if (limit) return readQuota(limit, now, offsetMinutes)
    // 最近一次读数都过去 5 小时了，那时的 5 小时窗口必然已经结束
    return { ...readQuota({ kind, percent: 0, resetsAt: null, seenAt }, now), state: kind === 'five_hour' && now - seenAt >= 5 * HOUR ? 'reset' as const : 'missing' as const }
  })
}

/** 只有“宽裕、偏快、透支”带数字；其余写数会分不清是多了还是少了 */
const signed = (q: Quota) => (q.spare !== null && /宽裕|偏快|透支/.test(q.word) ? `${q.word} ${Math.abs(q.spare)}%` : q.word)
/** 说不准的用灰色，免得看成结论 */
const wordColor = (q: Quota) => (q.verdict === 'unsure' ? C.sub : q.color)

const seenOf = (list: Quota[]) => Math.max(0, ...list.filter(q => q.state === 'ok').map(q => q.seenAt))
function age(list: Quota[], now: number): Line {
  const at = seenOf(list)
  if (at === 0) return []
  const old = now - at
  return old < 60_000 ? [sub('刚更新')] : [{ t: `${ago(old)}的读数`, c: old >= STALE ? C.orange : C.sub }]
}

function twoRows(q: Quota, width: number, nameWidth: number, leftWidth: number, withForecast: boolean): Line[] {
  const name = [text(q.name), pad(nameWidth - lineWidth([text(q.name)]))]
  if (q.state === 'missing') return [pick([[name, [sub('暂无读数')]]], width), gauge(0, width, C.track)]
  if (q.state === 'reset') return [pick([[[...name, bold('已重置', C.green)], [sub('下次回复后更新')]], [[...name, bold('已重置', C.green)]]], width), gauge(0, width, C.track)]
  const used = bold(`${q.percent}%`, q.color)
  const pace: Line = q.word === '' ? [] : [pad(2), { t: signed(q), c: wordColor(q) }]
  const word: Line = q.word === '' ? [] : [pad(1), { t: q.word, c: wordColor(q) }]
  // 几点重置写在上面一行，还剩多久写在进度条右边
  const far: Line = q.isOld ? [sub('下次回复后更新')] : q.resetClock !== '' ? [sub(`${q.resetClock} 重置`)] : q.left === null ? [] : [sub(`${span(q.left)}后重置`)]
  const near: Line = q.isOld ? [] : q.resetClock !== '' ? [sub(q.resetClock)] : q.left === null ? [] : [sub(span(q.left))]
  const tail = leftWidth > 0 && width - leftWidth >= 16 ? leftWidth + 2 : 0
  const bar = gauge(q.percent, width - tail, q.color, q.elapsed)
  const rows = [
    pick([[[...name, sub('已用 '), used, ...pace], far], [[...name, sub('已用 '), used, ...pace], near], [[...name, used, ...pace], far], [[...name, used, ...pace], near], [[...name, used, ...word], near], [[...name, used], near]], width),
    tail > 0 && q.left !== null ? [...bar, pad(2), ...rightOf(`剩 ${span(q.left)}`, leftWidth)] : bar,
  ]
  if (withForecast && q.early !== null) rows.push(pick([[[{ t: `照此速度会提前约 ${span(q.early)}用完`, c: q.color }]], [[{ t: `会提前约 ${span(q.early)}用完`, c: q.color }]]], width))
  return rows
}

const rightOf = (t: string, size: number): Line => [pad(size - lineWidth([sub(t)])), sub(t)]

function oneRow(q: Quota, width: number, nameWidth: number, wordWidth: number, leftWidth: number): Line {
  const name = [text(q.shortName), pad(nameWidth - lineWidth([text(q.shortName)]))]
  if (q.state === 'missing') return pick([[name, [sub('暂无读数')]]], width)
  if (q.state === 'reset') return pick([[name, [bold('已重置', C.green)]]], width)
  const used: Line = [pad(4 - `${q.percent}%`.length), bold(`${q.percent}%`, q.color)]
  const right: Line = [...used, pad(1), { t: q.word, c: wordColor(q) }, pad(wordWidth - lineWidth([sub(q.word)]) + 1), ...rightOf(q.left === null ? '' : q.resetClock || span(q.left), leftWidth)]
  const room = width - lineWidth(name) - lineWidth(right) - 1
  if (room < 6) return pick([[name, right], [name, used]], width)
  return [...name, ...gauge(q.percent, room, q.color, q.elapsed), pad(1), ...right]
}

const tiny = (q: Quota): Line => [sub(`${q.shortName} `), q.state === 'missing' ? sub('--') : q.state === 'reset' ? { t: '已重置', c: C.green } : bold(`${q.percent}%`, q.color)]

/** 从最全到最短的四种排法；任何高度下至少有最后一种 */
export function quotaVariants(list: Quota[], now: number, width: number): (() => Line[])[] {
  if (list.length === 0) return [() => [heading('额度', [], width), [sub('收到第一次回复后显示')]], () => [clip([sub('额度：收到第一次回复后显示')], width)]]
  const isOld = seenOf(list) > 0 && now - seenOf(list) >= STALE
  const longest = (names: string[]) => Math.max(...names.map(t => lineWidth([sub(t)])))
  const names = longest(list.map(q => q.name)) + (width < 36 ? 1 : 2)
  const shorts = longest(list.map(q => q.shortName)) + 1
  const words = longest(list.map(q => (q.state === 'ok' ? q.word : '')))
  const known = list.filter(q => q.state === 'ok' && q.left !== null)
  const clocks = known.length === 0 ? 0 : longest(known.map(q => q.resetClock || span(q.left!)))
  // 已经写了几点重置，才在进度条右边补“还剩多久”，不重复
  const lefts = known.some(q => q.resetClock !== '') ? longest(known.map(q => `剩 ${span(q.left!)}`)) : 0
  const note = () => (isOld ? [clip([{ t: `额度是${ago(now - seenOf(list))}的读数`, c: C.orange }], width)] : [])
  return [
    // 第一次看的人要能看懂竖线
    () => [heading('额度', [...(width >= 38 && list.some(q => q.elapsed !== null) ? [text('┃'), sub(' 时间走到哪 · ')] : []), ...age(list, now)], width), ...list.flatMap(q => twoRows(q, width, names, lefts, true))],
    () => [...list.flatMap(q => twoRows(q, width, names, lefts, false)), ...note()],
    () => [...list.map(q => oneRow(q, width, shorts, words, clocks)), ...note()],
    () => {
      const [first, ...rest] = list
      const left: Line = first!.state === 'ok' && first!.left !== null ? [sub(first!.resetClock !== '' ? ` ${first!.resetClock} 重置` : ` ${span(first!.left)}后重置`)] : []
      const others = rest.flatMap(q => [pad(2), ...tiny(q)])
      const old: Line = isOld ? [{ t: ' 旧', c: C.orange }] : []
      return [pick([[[...tiny(first!), ...left, ...others, ...old]], [[...tiny(first!), ...others, ...old]], [[...tiny(first!), ...others]]], width)]
    },
  ]
}
