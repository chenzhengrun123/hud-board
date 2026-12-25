import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { GitChange, Snapshot } from '../types'
import { addEdit, changesOf, editOf, fingerprint, newRound, resume } from './changes'
import type { Round } from './changes'
import { NoAnswer, report, runNode } from './node'

// “本轮改动”的取数：编辑类工具看真实结果，命令改的文件靠回合前后的 git 对比补。
// 所有工作都放到计时器里做，不让对话和工具等它。
const changes = atom({ plugin: 'hud-board', key: 'changes' } as const, null, { shape: 'changes-1' })

const MAX_FILE = 1_000_000
let round: Round | null = null
let isNotice = false
// git 太慢的目录，这个会话里不再试
const slow = new Set<string>()

function bridge<T>($: EngineInterface, input: object): Promise<T | { reason: 'nogit' | 'slow' }> {
  return runNode<T>($, 'changes', input, 12_000).catch(error => {
    // 到时限还没跑完（多半是网络盘卡住），这个会话里不再试
    if (!(error instanceof NoAnswer)) throw error
    report($, error)
    return { reason: 'slow' as const }
  })
}

/** 后台任务的通知也会开一个回合，但那是上一轮的延续，不清空。 */
export const heardPrompt = (kind: string, turnId: string | undefined) => {
  if (turnId === undefined) isNotice = kind === 'task-notification'
}

export async function startRound($: EngineInterface, text: string) {
  const isContinued = round !== null && (isNotice || text === '')
  isNotice = false
  if (isContinued) return
  const mine = newRound()
  round = mine
  await update($, changes, old => old && { ...old, isOld: true })
  $.clock.after(0, () => void snapshot($, mine))
}

async function snapshot($: EngineInterface, mine: Round) {
  try {
    mine.cwd = await $.session.cwd()
    const got = slow.has(mine.cwd) ? { reason: 'slow' as const } : await bridge<Snapshot>($, { cwd: mine.cwd })
    if ('reason' in got && got.reason === 'slow') slow.add(mine.cwd)
    if (mine.baseline === 'pending') mine.baseline = 'reason' in got ? got.reason : got
  } catch (error) {
    if (mine.baseline === 'pending') mine.baseline = 'failed'
    report($, error)
  }
}

export async function forget($: EngineInterface) {
  round = null
  isNotice = false
  await update($, changes, () => null)
}

/** 工具开跑前调用；返回的函数在跑完后调用。 */
export function watchTool($: EngineInterface, tool: string, agentId: string | undefined) {
  const before = round
  const isEarly = before?.baseline === 'pending'
  return async (ran: { result?: unknown; isError?: boolean; deny?: string; isReadOnly?: boolean }) => {
    const edit = editOf(tool, ran)
    const isCommand = ran.deny === undefined && !ran.isReadOnly && /^(Bash|PowerShell|Monitor|mcp__.*)$/.test(tool)
    if (!edit && !isCommand) return
    const mine = round ??= resume(await read($, changes))
    // 起点还没记下就已经有改动，git 对比就不准了，宁可标明没统计
    if ((isEarly && before === mine) || mine.baseline === 'pending') mine.baseline = 'late'
    if (edit) addEdit(mine, edit, agentId !== undefined)
    if (isCommand) mine.hasCommand = true
    settleSoon($)
  }
}

let isPending = false
let isRunning = false
let isWorking = false
export const setWorking = (value: boolean) => { isWorking = value }

export function settleSoon($: EngineInterface) {
  if (isPending || !round) return
  isPending = true
  $.clock.after(500, () => {
    isPending = false
    if (isRunning) return settleSoon($)
    if (!round) return
    isRunning = true
    void settle($, round).catch(error => report($, error)).finally(() => { isRunning = false })
  })
}

let compareMs = 0
async function settle($: EngineInterface, mine: Round) {
  if (mine.cwd === '') mine.cwd = await $.session.cwd()
  // 重读磁盘，这样格式化工具、命令的后续修改也算在净增减里
  await Promise.all([...mine.entries.values()].sort((a, b) => b.seq - a.seq).slice(0, 50).map(async entry => {
    const { path } = entry
    if (!(await $.fs.exists(path))) { entry.now = 'gone'; entry.stamp = ''; return }
    const { size, mtimeMs } = await $.fs.stat(path)
    if (entry.stamp === `${size} ${mtimeMs}`) return
    entry.stamp = `${size} ${mtimeMs}`
    entry.now = entry.base && size <= MAX_FILE ? fingerprint(await $.fs.read(path)) : null
  }).map(work => work.catch(() => {})))
  // 对比一次超过 0.8 秒的仓库，只在回合结束时对比
  if (mine.hasCommand && typeof mine.baseline !== 'string' && (!isWorking || compareMs < 800)) {
    const { seq } = mine
    const start = await $.clock.now()
    const got = await bridge<{ changes: GitChange[] }>($, mine.baseline).catch(error => {
      report($, error)
      return { reason: 'failed' as const }
    })
    compareMs = (await $.clock.now()) - start
    if ('reason' in got) {
      if (got.reason === 'slow') slow.add(mine.cwd)
      mine.baseline = got.reason
      mine.git = null
    } else mine.git = { seq, root: mine.baseline.root, changes: got.changes }
  }
  const view = changesOf(mine)
  // 收尾时下一轮可能已经开始：新一轮还没改文件就把它当“上次”，否则丢掉
  const isOld = mine !== round
  if (!round || (isOld && round.entries.size > 0)) return
  await update($, changes, old => (view.total > 0 ? { ...view, isOld } : old && !old.isOld ? null : old))
}
