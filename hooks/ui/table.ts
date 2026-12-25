import { C, bold, count, heading, lineWidth, pad, sub, usd, widthOf } from './text'
import type { Line, Usage } from './types'

export const totalOf = (u: Usage) => u.input + u.output + u.read + u.write
/** 缓存命中率 = 缓存读取 ÷（新增输入 + 缓存写入 + 缓存读取） */
export const hitOf = (u: Usage) => { const all = u.input + u.write + u.read; return all > 0 ? `${u.read < all ? Math.min(99, Math.round((u.read / all) * 100)) : 100}%` : '--' }
export const priceOf = (u: Usage) => (totalOf(u) === 0 ? '$0' : usd(u.usd, u.unpriced.length > 0))

export type Item = { name: string; usage: Usage; isMain?: boolean }

/** 用量表：左边是名称，右边依次总量、输出、命中、参考价；窄了先去掉输出，再去掉命中 */
export function usageTable(title: string, items: Item[], width: number, hasHeading = true): Line[] {
  const all = [
    { name: '总量', of: (u: Usage) => count(totalOf(u)) },
    { name: '输出', of: (u: Usage) => count(u.output) },
    { name: '命中', of: hitOf },
    { name: '参考价', of: priceOf },
  ]
  const first = Math.max(widthOf(title), ...items.map(x => widthOf(x.name)))
  for (const keep of [[0, 1, 2, 3], [0, 2, 3], [0, 3]]) {
    const cols = keep.map(i => ({ name: all[i]!.name, cells: items.map(x => all[i]!.of(x.usage)) })).map(c => ({ ...c, size: Math.max(widthOf(c.name), ...c.cells.map(widthOf)) }))
    const need = first + cols.reduce((n, c) => n + c.size + 2, 0)
    if (need > width && keep.length > 2) continue
    // 多出来的宽度平均分给各列，右边始终对齐到边
    const spare = Math.max(0, width - need)
    const each = Math.floor(spare / cols.length)
    const row = (left: Line, cells: Line): Line => {
      const out: Line = [...left, pad(first + (spare - each * cols.length) - lineWidth(left))]
      cells.forEach((s, i) => out.push(pad(cols[i]!.size + 2 + each - widthOf(s.t)), s))
      return out
    }
    return [
      ...(hasHeading ? [row([bold(title)], cols.map(c => sub(c.name)))] : []),
      ...items.map((x, i) => row([x.isMain ? bold(x.name) : sub(x.name)], cols.map((c, k) => ({ t: c.cells[i]!, c: c.cells[i] === '未知' ? C.sub : k === 0 && x.isMain ? C.text : k === cols.length - 1 && x.isMain ? C.peach : x.isMain ? C.text : '#b0b0b0', b: x.isMain && (k === 0 || k === cols.length - 1) })))),
    ]
  }
  return [heading(title, [], width)]
}

/** 标题行里的参考价：有模型查不到单价时，旁边直接写“不完整” */
export const priceLine = (u: Usage): Line => [sub('参考价 '), bold(totalOf(u) === 0 ? '$0' : usd(u.usd), C.peach), ...(u.unpriced.length > 0 ? [{ t: ' 不完整', c: C.orange }] : [])]
