import type { Line, Seg } from './types'

// 文字宽度、截断、数字写法、基本图形。只做计算，不碰引擎、Node 和 DOM。
// 宽度算法沿用现有 hud-board 的 board.ts。

export const C = {
  text: '#eeeeee', sub: '#808080', line: '#484848', track: '#323232', dark: '#0a0a0a', chip: '#262626',
  purple: '#9d7cd8', green: '#7fd88f', orange: '#f5a742', peach: '#fab283', cyan: '#56b6c2', red: '#e06c75',
} as const

const isWide = (cp: number) =>
  (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
const segmenter = new Intl.Segmenter()
const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s)
export const glyphs = (s: string) => (isAscii(s) ? Array.from(s) : Array.from(segmenter.segment(s), x => x.segment))
export const glyphWidth = (g: string) =>
  isWide(g.codePointAt(0)!) || /\p{Emoji_Presentation}|\ufe0f/u.test(g) ? 2 : /^[\p{Mn}\p{Me}\p{Cf}]+$/u.test(g) ? 0 : 1
export const widthOf = (s: string) => (isAscii(s) ? s.length : glyphs(s).reduce((n, g) => n + glyphWidth(g), 0))
export const lineWidth = (line: Line) => line.reduce((n, s) => n + widthOf(s.t), 0)

/** 去掉换行、控制符、改变书写方向的隐形字符（保留拼表情用的 \u200d） */
export const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')

export function cut(s: string, max: number) {
  const flat = clean(s)
  if (max <= 0) return ''
  if (widthOf(flat) <= max) return flat
  let out = ''
  let used = 0
  for (const g of glyphs(flat)) {
    const w = glyphWidth(g)
    if (used + w > max - 1) break
    out += g
    used += w
  }
  return `${out.trimEnd()}…`
}

/** 路径太长时先省前面的目录，再省文件名中间，保住文件名开头和后缀 */
export function cutPath(path: string, max: number) {
  const flat = clean(path)
  if (widthOf(flat) <= max) return flat
  const parts = flat.split('/')
  for (let i = 1; i < parts.length; i++) {
    const tail = `…/${parts.slice(i).join('/')}`
    if (widthOf(tail) <= max) return tail
  }
  const name = glyphs(parts[parts.length - 1]!)
  let end = ''
  while (name.length > 0 && widthOf(end) + glyphWidth(name[name.length - 1]!) <= Math.floor((max - 1) / 2)) end = name.pop()! + end
  let start = ''
  for (const g of name) {
    if (widthOf(start) + glyphWidth(g) + 1 + widthOf(end) > max) break
    start += g
  }
  return max > 0 ? `${start}…${end}` : ''
}

export const pad = (n: number): Seg => ({ t: ' '.repeat(Math.max(0, n)) })
export const sub = (t: string): Seg => ({ t, c: C.sub })
export const text = (t: string): Seg => ({ t, c: C.text })
export const bold = (t: string, c: string = C.text): Seg => ({ t, c, b: true })

export function clip(line: Line, max: number): Line {
  let room = max
  const out: Line = []
  for (const s of line) {
    if (room <= 0) break
    const t = widthOf(s.t) <= room ? s.t : cut(s.t, room)
    room -= widthOf(t)
    if (t !== '') out.push({ ...s, t })
  }
  return out
}

/** 左右两头对齐；放不下时先舍右边，再截左边 */
export function between(left: Line, right: Line, width: number): Line {
  const gap = width - lineWidth(left) - lineWidth(right)
  if (right.length > 0 && gap < 1) return clip(left, width)
  return right.length === 0 ? clip(left, width) : [...left, pad(gap), ...right]
}

/** 从最全到最短的几种写法里，取第一种放得下的；都放不下就截断最后一种 */
export function pick(options: [Line, Line?][], width: number): Line {
  for (const [left, right = []] of options)
    if (lineWidth(left) + lineWidth(right) + (right.length > 0 ? 2 : 0) <= width) return between(left, right, width)
  const [left, right = []] = options[options.length - 1]!
  return between(left, right, width)
}

/** 几个小项用分隔符连成一行，放不下的从后面丢掉 */
export function join(items: Line[], width: number, mark = ' · '): Line {
  const out: Line = []
  let used = 0
  for (const item of items) {
    if (item.length === 0) continue
    const need = lineWidth(item) + (used > 0 ? widthOf(mark) : 0)
    if (used + need > width) {
      if (used === 0) return clip(item, width)
      break
    }
    if (used > 0) out.push({ t: mark, c: C.line })
    out.push(...item)
    used += need
  }
  return out
}

/** 950 → 950，2633 → 2.6K，103250 → 103K，1234567 → 1.2M；百位以上不带小数 */
export function count(n: number) {
  if (!Number.isFinite(n)) return '--'
  const x = Math.max(0, Math.round(n))
  if (x < 1000) return String(x)
  const [value, unit] = x < 999_500 ? [x / 1e3, 'K'] : [x / 1e6, 'M']
  return `${value < 99.95 ? value.toFixed(1).replace(/\.0$/, '') : Math.round(value)}${unit}`
}
/** 电脑本机时区的时刻：今天的只写几点，明天的带“明天”，再远带日期 */
export function clockAt(ms: number, now: number, offsetMinutes: number) {
  const iso = (t: number) => new Date(t + offsetMinutes * 60_000).toISOString()
  const [at, day] = [iso(ms), iso(ms).slice(0, 10)]
  const time = at.slice(11, 16)
  return day === iso(now).slice(0, 10) ? time : day === iso(now + 86_400_000).slice(0, 10) ? `明天 ${time}` : `${at.slice(5, 10)} ${time}`
}
export function span(ms: number) {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m >= 1440) return `${Math.floor(m / 1440)}天${Math.floor((m % 1440) / 60)}小时`
  if (m >= 60) return m % 60 === 0 ? `${m / 60}小时` : `${Math.floor(m / 60)}小时${m % 60}分`
  return m < 1 ? '不到1分钟' : `${m}分钟`
}
export function ago(ms: number) {
  if (ms < 60_000) return '刚刚'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}分钟前`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}小时前`
  return `${Math.floor(ms / 86_400_000)}天前`
}
export const took = (ms: number) => {
  const s = Math.max(0, ms) / 1000
  return s < 9.95 ? `${s.toFixed(1)}秒` : s < 59.5 ? `${Math.round(s)}秒` : s < 3570 ? `${Math.round(s / 60)}分` : `${(s / 3600).toFixed(1)}小时`
}
/** 参考价；有一部分模型查不到单价时带 +，全都查不到写“未知” */
export function usd(n: number | null, isPartial = false) {
  if (n === null || !Number.isFinite(n)) return '未知'
  const t = n >= 1000 ? `$${Math.round(n).toString().replace(/\B(?=(\d{3})+$)/g, ',')}` : n >= 100 ? `$${n.toFixed(0)}` : n > 0 && n < 0.005 ? '<$0.01' : `$${n.toFixed(2)}`
  return isPartial ? `${t}+` : t
}

export function modelName(id: string) {
  const m = /(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(id)
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1).toLowerCase()} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : clean(id) || '未知模型'
}

/** 引擎报的压缩点没算用户设的百分比，两者取小；关掉自动压缩（compactAt 为 null）就用整个窗口。算法同现有面板 */
export function contextLimit(window: number, compactAt: number | null, compactPct: number | null) {
  if (compactAt === null) return { limit: window, isCompactPoint: false }
  return { limit: compactPct === null ? compactAt : Math.min(compactAt, Math.round(((compactAt + 13_000) * compactPct) / 100)), isCompactPoint: true }
}

/** 小节标题：粗体标题、细线、右侧一句话 */
export function heading(title: string, right: Line, width: number): Line {
  const tail = widthOf(title) + lineWidth(right) + 5 <= width ? right : []
  const rule = width - widthOf(title) - 1 - (tail.length > 0 ? lineWidth(tail) + 1 : 0)
  return [bold(title), pad(1), { t: '─'.repeat(Math.max(0, rule)), c: C.track }, ...(tail.length > 0 ? [pad(1), ...tail] : [])]
}

/** 进度条；tick 是“时间走到哪”的刻度（0～100） */
export function gauge(percent: number, width: number, color: string, tick: number | null = null): Line {
  const p = Math.max(0, Math.min(100, percent))
  const full = p > 0 ? Math.max(1, Math.round((p / 100) * width)) : 0
  if (tick === null) return [{ t: '━'.repeat(full), c: color }, { t: '━'.repeat(width - full), c: C.track }]
  const at = Math.max(0, Math.min(width - 1, Math.round((Math.max(0, Math.min(100, tick)) / 100) * width)))
  const piece = (from: number, to: number): Line => {
    const mid = Math.max(from, Math.min(to, full))
    return [{ t: '━'.repeat(mid - from), c: color }, { t: '━'.repeat(to - mid), c: C.track }]
  }
  return [...piece(0, at), { t: '┃', c: C.text }, ...piece(at + 1, width)]
}

/** 总长由 percent 决定，再按各类占比分色；太小的类别不占格 */
export function stacked(parts: { value: number; color: string }[], percent: number, width: number): Line {
  const full = percent > 0 ? Math.max(1, Math.min(width, Math.round((percent / 100) * width))) : 0
  const total = Math.max(1e-9, parts.reduce((n, x) => n + x.value, 0))
  let sum = 0
  let used = 0
  const out: Line = []
  for (const part of parts) {
    sum += part.value
    const end = Math.round((sum / total) * full)
    if (end > used) out.push({ t: '━'.repeat(end - used), c: part.color })
    used = Math.max(used, end)
  }
  out.push({ t: '━'.repeat(width - used), c: C.track })
  return out
}
