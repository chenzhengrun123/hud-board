import type { Spent } from '../types'

// 自报花费留最近几次读数，引擎好挑一个能和明细对上时刻的。规则与 bridge/data/live.mjs 的 extend 完全相同（dev\readings-check.mjs 会对照）。
const KEEP = 12
export function extend(list: Spent[], usd: number | null, at: number, start: number | null): Spent[] {
  if (usd === null || !(usd >= 0)) return list
  const last = list.at(-1)
  // 累计起点变了或数变小了，说明计数器换过，旧读数作废
  const kept = last && (last.start !== start || last.usd > usd + 1e-9 || last.at > at) ? [] : [...list]
  if (kept.at(-1)?.usd === usd) kept.pop()
  return [...kept, { usd, at, start }].slice(-KEEP)
}
