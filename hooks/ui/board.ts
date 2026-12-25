import { hasForks } from './notes'
import { type Block, fit } from './fit'
import { quotaVariants, readQuotas } from './quota'
import { selfBlocks } from './self'
import { sessionList } from './sessions'
import { C, clip, cut, lineWidth, pad, sub, widthOf } from './text'
import type { Action, Hit, Input, Line, Output, Period, Tab } from './types'
import { overviewBlocks } from './usage'

// 总入口。数据进，带颜色的文字行和点击位置出；不碰引擎、Node 和 DOM，也不读时钟。

export const TABS: { tab: Tab; name: string }[] = [{ tab: 'self', name: '本对话' }, { tab: 'sessions', name: '全部对话' }]
export const MIN_WIDTH = 30
export const MAX_WIDTH = 64

function tabLine(tab: Tab, width: number): Line {
  const draw = (hasNumber: boolean): Line => TABS.flatMap((x, i): Line => {
    const k = `tab:${x.tab}`
    const isOn = x.tab === tab
    const bg = isOn ? C.purple : C.chip
    const label = `${hasNumber ? `${i + 1} ` : ''}${x.name}`
    return [...(i > 0 ? [pad(1)] : []), { t: ` ${label} `, c: isOn ? C.dark : '#b0b0b0', bg, b: isOn, k }]
  })
  const full = draw(true)
  return lineWidth(full) <= width ? full : draw(false)
}

/** 点击目标的 key 换成要做的事 */
export function actionOf(key: string): Action | null {
  const at = key.indexOf(':')
  const [kind, value] = [key.slice(0, at), key.slice(at + 1)]
  if (kind === 'tab' && TABS.some(x => x.tab === value)) return { kind, tab: value as Tab }
  if (kind === 'period' && (value === 'today' || value === 'week' || value === 'month')) return { kind, period: value as Period }
  return kind === 'session' && value !== '' ? { kind, id: value } : null
}

/** 把一行切成一段段：有 key 的画成按钮，没有的画成普通文字 */
export function pieces(line: Line): { key: string | null; segs: Line }[] {
  const out: { key: string | null; segs: Line }[] = []
  for (const s of line) {
    if (s.t === '') continue
    const last = out[out.length - 1]
    if (last && last.key === (s.k ?? null)) last.segs.push(s)
    else out.push({ key: s.k ?? null, segs: [s] })
  }
  return out
}

function hitsOf(lines: Line[]): Hit[] {
  const hits: Hit[] = []
  lines.forEach((line, row) => {
    let at = 0
    for (const p of pieces(line)) {
      const size = p.segs.reduce((n, s) => n + widthOf(s.t), 0)
      const action = p.key === null ? null : actionOf(p.key)
      if (p.key !== null && action) hits.push({ key: p.key, row, from: at, to: at + size, action })
      at += size
    }
  })
  return hits
}

export function render(input: Input): Output {
  const { ledger, live, now } = input
  const tab: Tab = input.tab === 'self' ? 'self' : 'sessions'
  const width = Math.max(1, Math.floor(input.width))
  const rows = Math.max(1, Math.floor(input.rows))
  const tabs: Block = { id: 'tabs', variants: [() => [tabLine(tab, width)]] }

  let lines: Line[]
  let maxSkip = 0
  if (tab === 'self') {
    const quotas = readQuotas([ledger?.limits ?? [], live?.limits ?? []], now, ledger?.offsetMinutes)
    const page = selfBlocks(live, ledger, now, width)
    lines = fit([tabs, { id: 'quota', variants: quotaVariants(quotas, now, width) }, ...page.blocks], page.steps, rows)
  } else if (!ledger) lines = fit([tabs, { id: 'wait', variants: [() => [[sub(cut('正在统计所有对话，第一次要等几秒', width))]]] }], ['gap'], rows)
  else {
    const skip = Math.max(0, input.skip ?? 0)
    const note: Line[] = rows >= 16 && hasForks(ledger) ? [[sub(cut('分支对话含复制的旧记录，相加会大于总计', width))]] : []
    const list = (most: number) => sessionList(ledger, now, width, most, input.openId ?? null, skip)
    const page = (body: Line[]) => { const x = overviewBlocks(ledger, input.period ?? 'today', width, body); return fit([tabs, ...x.blocks], x.steps, rows) }
    // 清单能长能短：先给它留够在线对话的地方，别的块收到位后，剩下的行全归它
    const online = ledger.sessions.filter(s => s.state !== 'closed').length
    const want = Math.min(Math.max(4, online * 2 + 6), Math.max(3, Math.floor(rows * 0.4)))
    const first = [...list(want).lines, ...note]
    const free = rows - page(first).length
    const full = list(first.length - note.length + Math.max(0, free))
    lines = page([...full.lines, ...note])
    maxSkip = full.maxSkip
  }

  lines = lines.slice(0, rows).map(line => (lineWidth(line) <= width ? line : clip(line, width)))
  return { lines, hits: hitsOf(lines), maxSkip }
}

