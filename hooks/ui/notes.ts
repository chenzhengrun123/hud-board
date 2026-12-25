import { cut, modelName, sub, text, usd } from './text'
import type { Ledger, Line, Usage } from './types'

// 各种“数字不全”的说明，集中在一处，免得各页说法不一。

const UNPRICED = /^查不到单价/

/** 没写进对话记录、查不到明细的花费；没有就是 null，界面不占位 */
export const unloggedNote = (ledger: Ledger): string | null => {
  // 字段缺了也不出错：旧缓存里可能没有
  const amount = ledger.unlogged?.all
  return typeof amount === 'number' && amount >= 0.01 ? `另有${(ledger.unlogged?.skipped ?? 0) > 0 ? '至少约 ' : '约 '}${usd(amount)} 后台请求没有明细，未计入` : null
}

/** 本对话花了多少：优先用 Claude Code 自己报的数，它包含没写进记录的后台请求 */
export function selfSpend(ledger: Ledger): { value: Line; tail: string } | null {
  const total = ledger.self?.total
  if (!total) return null
  const own = ledger.selfUsd ?? { value: total.usd, source: 'log' as const, at: null }
  const isReported = own.source === 'reported' && own.value !== null
  const isPartial = !isReported && total.unpriced.length > 0
  const extra = !isReported ? 0 : typeof ledger.unlogged?.self === 'number' ? ledger.unlogged.self : total.usd !== null && total.unpriced.length === 0 ? own.value! - total.usd : 0
  return {
    value: [text(usd(own.value)), sub(isReported ? ' 参考价' : isPartial ? ' 不完整' : ' 按记录')],
    tail: extra >= 0.01 ? `含 ${usd(extra)} 没有明细` : '',
  }
}

/** 有模型查不到单价时的说明 */
export function unpricedNote(list: Usage[], width: number): Line {
  const names = [...new Set(list.flatMap(u => u.unpriced))].map(modelName)
  return names.length === 0 ? [] : [sub(cut(`带 + 的不完整：${names[0]}${names.length > 1 ? ` 等 ${names.length} 个模型` : ''} 单价未知`, width))]
}

/** 分支出来的对话带着复制来的旧记录，各行相加会比总计多；引擎说没有重复（原对话没列出来等）就不提示 */
export function hasForks(ledger: Ledger): boolean {
  return ledger.sessions.some(s => s.isFork) && ledger.rowsOverlap !== false
}

/** 去掉界面别处已经说过的 */
export const plainWarnings = (ledger: Ledger) => ledger.warnings.filter(w => !UNPRICED.test(w))
