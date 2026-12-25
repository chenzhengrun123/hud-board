import type { Line } from './types'

/** 页面的一块：variants 从最全到最短，空数组表示这一块整个不要了 */
export type Block = { id: string; variants: (() => Line[])[] }

/**
 * 按 steps 的顺序一级级收紧，直到放得下；然后反过来看哪些收紧其实不必，能还原就还原。
 * steps 里每出现一次块名，那一块就缩短一级；'gap' 表示去掉块之间的空行。
 */
export function fit(blocks: Block[], steps: string[], rows: number): Line[] {
  const made = new Map<string, Line[]>()
  const at = new Map(blocks.map(b => [b.id, 0]))
  at.set('gap', 0)
  const draw = (b: Block) => {
    const i = at.get(b.id)!
    const key = `${b.id}:${i}`
    if (!made.has(key)) made.set(key, b.variants[i]!())
    return made.get(key)!
  }
  const height = () => {
    const sizes = blocks.map(b => draw(b).length).filter(n => n > 0)
    return sizes.reduce((n, x) => n + x, 0) + (at.get('gap') === 0 ? Math.max(0, sizes.length - 1) : 0)
  }
  const most = (id: string) => (id === 'gap' ? 1 : (blocks.find(b => b.id === id)?.variants.length ?? 1) - 1)
  const taken: string[] = []
  for (const id of steps) {
    if (height() <= rows) break
    if (at.get(id) === undefined || at.get(id)! >= most(id)) continue
    at.set(id, at.get(id)! + 1)
    taken.push(id)
  }
  for (const id of taken.reverse()) {
    at.set(id, at.get(id)! - 1)
    if (height() > rows) at.set(id, at.get(id)! + 1)
  }
  const out: Line[] = []
  for (const b of blocks) {
    const lines = draw(b)
    if (lines.length === 0) continue
    if (out.length > 0 && at.get('gap') === 0) out.push([])
    out.push(...lines)
  }
  return out.slice(0, rows)
}
