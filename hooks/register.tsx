import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Ledger, Line, Live, Period, Tab } from '../types'
import { clearLive, endTurn, heard, isBusy, liveOf, noteNotice, noteTool, pullAgents, pullReading, readingAt, setBranch, setJobs, setStatus } from './live'
import { NoAnswer, report, runNode } from './node'
import { beat, isPidKnown, leave, loadTaste, notePid, othersChanged, placeOf, saveTaste } from './share'
import type { Place } from './share'
import { forget, heardPrompt, setWorking, settleSoon, startRound, watchTool } from './track'
import { actionOf, MAX_WIDTH, pieces, render, TABS } from './ui/board'
import { ago, C, clip, lineWidth, pad } from './ui/text'

const PANE = 'hud-board'
const OPEN = { id: PANE, title: 'HUD 看板', columns: 44 }

const ledger = atom({ plugin: 'hud-board', key: 'ledger' } as const, null, { shape: 'v2-1' })
const view = atom({ plugin: 'hud-board', key: 'view' } as const, { tab: 'self', period: 'today', openId: null, skip: 0 }, { shape: 'v2-2' })
const problem = atom({ plugin: 'hud-board', key: 'problem' } as const, '')
const now = atom({ plugin: 'hud-board', key: 'now' } as const, 0)

const PERIODS: Period[] = ['today', 'week', 'month']
const TICK = 5_000
const EVERY = { working: 15_000, idle: 30_000 }
const GAP = 5_000

let place: Place | null = null
let isWorking = false
let isVisible = false

// —— 取数：同一时间只跑一个；面板看不见时不跑 ——
let isPending = false
// 手动刷新会作废还在等的那次，不受失败后的等待限制
let round = 0
let isGathering = false
let endedAt = 0
let fails = 0
let isFullDue = true
let isBranchDue = true
// git 太慢的目录，这个窗口里不再看分支
const slow = new Set<string>()

type Gathered = { ppid: number; ledger: Ledger; branch?: Live['branch'] | 'slow' }
async function gather($: EngineInterface) {
  if (!place) return
  // 先写心跳再统计，统计里才有本窗口的最新状态
  await pulse($, isFullDue)
  isFullDue = false
  const cwd = await $.session.cwd()
  const hasBranch = isBranchDue && !slow.has(cwd)
  isBranchDue = false
  const got = await runNode<Gathered>($, 'gather', { ...place, sessionId: await $.session.id(), ...(hasBranch ? { cwd } : {}) }, 20_000)
  notePid(got.ppid)
  if (got.branch === 'slow') slow.add(cwd)
  if (hasBranch) await setBranch($, got.branch === 'slow' ? null : got.branch ?? null)
  await update($, ledger, () => got.ledger)
}
function soon($: EngineInterface, delay = 1200) {
  if (isPending) return
  isPending = true
  const mine = round
  $.clock.after(delay, async () => {
    if (mine !== round) return
    isPending = false
    if (isGathering) return soon($)
    if (!isVisible && isPidKnown()) return
    const wait = endedAt + GAP * 2 ** Math.min(fails, 5) - (await $.clock.now())
    if (endedAt > 0 && isPidKnown() && wait > 0) return soon($, wait)
    isGathering = true
    try {
      await gather($)
      fails = 0
      await update($, problem, () => '')
    } catch (error) {
      fails++
      report($, error)
      await update($, problem, () => (error instanceof NoAnswer ? '统计超时或没跑起来' : '统计出错'))
    }
    isGathering = false
    endedAt = await $.clock.now()
    if (!isPidKnown()) soon($, 2000)
  })
}
async function refresh($: EngineInterface) {
  isFullDue = isBranchDue = true
  fails = endedAt = 0
  isVisible = true
  round++
  isPending = false
  soon($, 0)
}

// —— 心跳：每 5 秒看一次，有变化或满 14 秒才写 ——
/** 换对话时，旧编号在引擎里还会停留一小会儿，别又把它写成在线 */
let leftId = ''
async function pulse($: EngineInterface, isFull = false) {
  if (!place) return
  await setStatus($, (await $.session.info()).state?.status)
  await pullAgents($)
  await pullReading($, isFull)
  const live = await liveOf($, await read($, ledger))
  const id = await $.session.id()
  isWorking = live?.state === 'working'
  if (id !== leftId) leftId = ''
  if (live && leftId === '') await beat($, place, id, live, readingAt(), live.agents.filter(isBusy).length)
}
async function tick($: EngineInterface) {
  if (!place) return
  const wasVisible = isVisible
  isVisible = (await $.ui.panes()).some(x => x.id === PANE && x.isPlaced && x.isShown)
  if (!isGathering) await pulse($)
  if (!isVisible) return
  const time = await $.clock.now()
  // 有东西在跑才需要秒级走字，平时半分钟走一次就够
  if (isWorking || time - (await read($, now)) >= 30_000) await update($, now, () => time)
  if (await othersChanged($, place) || !wasVisible || time - endedAt >= (isWorking ? EVERY.working : EVERY.idle)) soon($, 0)
}

// —— 页签 ——
async function show($: EngineInterface, change: Partial<{ tab: Tab; period: Period }>) {
  await update($, view, old => ({ ...old, ...change, openId: null, skip: 0 }))
  if (place) await saveTaste($, place, await read($, view))
}
async function press($: EngineInterface, key: string) {
  const action = actionOf(key)
  if (action?.kind === 'tab') await show($, { tab: action.tab })
  if (action?.kind === 'period') await show($, { period: action.period })
  if (action?.kind === 'session') await update($, view, old => ({ ...old, openId: old.openId === action.id ? null : action.id }))
}
// 最近一次画出来时还能往下滚几个对话
let maxSkip = 0

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'board', description: '打开右侧看板，可直接切换页签或刷新', argumentHint: '[本对话|全部对话|刷新]', immediate: true })
    const result = await next(e)
    place = await placeOf($)
    if (place) {
      // 新窗口沿用最近一次选的页签；只是重载时保持这个窗口自己选的
      const isChosen = (await $.state.get({ plugin: 'hud-board', key: 'view' } as const)).version > 0
      const taste = isChosen ? {} : await loadTaste($, place)
      // 旧版单独有一页“用量”，已并进“全部对话”
      const last = String(taste.tab) === 'usage' ? 'sessions' : taste.tab
      await update($, view, old => ({ ...old, tab: TABS.find(x => x.tab === last)?.tab ?? old.tab, period: PERIODS.find(x => x === taste.period) ?? old.period }))
    } else await update($, problem, () => '找不到配置目录，没法统计')
    void $.ui.open(OPEN).catch(error => report($, error))
    soon($, 0)
    let isTicking = false
    $.clock.every(TICK, () => {
      if (isTicking) return
      isTicking = true
      void tick($).catch(error => report($, error)).finally(() => { isTicking = false })
    })
    return result
  })

  on('session.end', async ($, e, next) => {
    leftId = e.sessionId
    if (place) await leave($, place, e.sessionId)
    return next(e)
  })

  on('command.run', { command: 'board' }, async ($, e) => {
    const word = e.args.trim()
    // “用量”已并进“全部对话”，旧的叫法照样认
    const found = word === '用量' || word === '3' ? TABS[1] : TABS.find((x, i) => word !== '' && (word === String(i + 1) || x.name.startsWith(word)))
    if (word !== '' && !found && word !== '刷新') return { text: `没有“${word}”。可用：本对话、全部对话、刷新`, isTextDisplayOnly: true }
    if (found) await show($, { tab: found.tab })
    await $.ui.open(OPEN)
    await refresh($)
    return { text: found ? `看板已切到“${found.name}”。` : word === '刷新' ? '看板正在刷新。' : '看板已打开。', isTextDisplayOnly: true }
  })

  on('session.state', async ($, e, next) => {
    await setStatus($, e.status)
    void pulse($).catch(error => report($, error))
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await heard($)
    isFullDue = true
    soon($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    heardPrompt(e.origin.kind, e.turnId)
    if (e.origin.kind === 'task-notification') await noteNotice($, e.text)
    return next(e)
  })

  // 换会话、清空、回退之后，原来的改动清单和本对话的数字不再对得上
  on('session.load', async ($, e, next) => {
    const chosen = await read($, view)
    const result = await next(e)
    if (result.skip === undefined) {
      // 换对话会清空引擎里存的值，页签要留着
      await update($, view, () => ({ ...chosen, openId: null, skip: 0 }))
      await forget($)
      await clearLive($)
      await update($, ledger, old => old && { ...old, self: null, recent: undefined })
      await refresh($)
    }
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId) void pullAgents($)
    else {
      setWorking(true)
      await startRound($, e.text)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.reason === 'answer') await heard($)
    if (e.agentId) void pullAgents($)
    else {
      setWorking(false)
      await pullReading($, false)
      await endTurn($)
    }
    isFullDue = isBranchDue = true
    soon($)
    // 最后一条回复可能晚几秒才写进对话记录，再补一次
    if (!e.agentId) $.clock.after(8000, () => soon($, 0))
    settleSoon($)
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    await setJobs($, (e.background_tasks ?? []).filter(x => x.type !== 'subagent').map(x => ({ id: x.id, text: x.description || x.command || x.name || x.type })))
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    await heard($)
    soon($)
    const done = await noteTool($, e)
    const finish = watchTool($, e.tool, e.agentId)
    const ran = await next(e).catch(async error => { await done(null); throw error })
    await Promise.all([finish(ran), done(ran)]).catch(error => report($, error))
    if (!ran.isReadOnly) isBranchDue = true
    isFullDue = true
    soon($)
    return ran
  })

  // 点过面板之后（或 ctrl+x tab）可以按键切换；不会拦输入框里的字
  on('ui.key', { component: 'Pane', requestId: PANE, key: ['1', '2', '3'] }, async ($, e) => {
    await show($, { tab: e.key === '1' ? 'self' : 'sessions' })
    return {}
  })

  // “全部对话”放不下时用滚轮翻
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const { tab } = await read($, view)
    if (tab !== 'sessions' || e.origin.kind !== 'person') return next(e)
    await update($, view, old => ({ ...old, skip: Math.max(0, Math.min(maxSkip, old.skip + Math.sign(e.by))) }))
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const [data, { tab, period, openId, skip }, time, trouble] = [await read($, ledger), await read($, view), await read($, now), await read($, problem)]
    const live = await liveOf($, data)
    // 自己这一行用眼前的状态，不等下一次统计
    const shown = data && live ? { ...data, sessions: data.sessions.map(s => (s.isSelf ? { ...s, state: live.state, context: live.context, agentsRunning: live.agents.filter(isBusy).length } : s)) } : data
    const width = Math.min(MAX_WIDTH, e.props.bodyColumns - 2)
    const rows = e.props.scroll.bodyRows - (trouble === '' ? 0 : 1)
    const drawn = render({ tab, ledger: shown, live, now: Math.max(time, data?.at ?? 0), width, rows, period, openId, skip })
    maxSkip = drawn.maxSkip
    const lines = [...drawn.lines]
    const room = width - lineWidth(lines[0] ?? []) - 3
    if (lines[0] && room >= 1) lines[0] = [...lines[0], pad(room), { t: ' ↻ ', c: C.sub, bg: C.chip, k: 'refresh' }]
    if (trouble !== '') lines.push(clip([{ t: `! ${trouble}${data ? `，显示的是${ago(Math.max(0, time - data.at))}的数` : ''}`, c: C.orange }], width))
    const paint = (line: Line) => line.map(s => <Text color={s.c} backgroundColor={s.bg} bold={s.b}>{s.t}</Text>)
    return (
      <Box flexDirection="column" paddingX={1}>
        {lines.map(line => (
          line.some(s => s.k)
            ? <Box>{pieces(line).map(p => (p.key === null
              ? <Text>{paint(p.segs)}</Text>
              : <Button key={p.key} plain onPress={() => (p.key === 'refresh' ? refresh($) : press($, p.key!))}>{paint(p.segs)}</Button>))}</Box>
            : <Text wrap="truncate-end">{line.length === 0 ? ' ' : paint(line.filter(s => s.t !== ''))}</Text>
        ))}
      </Box>
    )
  })
}
