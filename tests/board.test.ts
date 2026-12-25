import { expect, test } from 'claude-code/testing'

import { mergeAgents } from '../hooks/live'
import { extend } from '../hooks/readings'
import { render } from '../hooks/ui/board'
import { quotaVariants, readQuotas } from '../hooks/ui/quota'
import { clockAt, count } from '../hooks/ui/text'
import type { Limit } from '../types'
import { engine, ledger, open, PANE, paneText, T0 } from './engine'

const HOME = 'C:\\cfg\\plugins\\hud-board\\v2'
const board = ($: any, args: string) => $.command.run({ command: 'board', args })
const beatOf = (disk: Record<string, string>) => JSON.parse(disk[`${HOME}\\beats\\me.77.json`]!)

test('页签：命令、按键、鼠标都能切，选择会存下来', async ($: any, on: any) => {
  const { clock, disk } = engine(on)
  await open($, clock)
  expect(await paneText($)).toMatch(/本轮|本对话花费/)
  expect((await board($, '用量')).text).toMatch(/全部对话/)
  expect(JSON.parse(disk[`${HOME}\\view.json`]!)).toEqual({ tab: 'sessions', period: 'today' })
  expect(await paneText($)).toMatch(/今天每小时/)
  await board($, '2')
  expect(await paneText($)).toMatch(/对话b/)
  await board($, '本')
  expect(await paneText($)).not.toMatch(/对话b/)
  expect((await board($, '不存在')).text).toMatch(/没有“不存在”/)

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab:sessions' })
  await ui.unmount()
  expect(await paneText($)).toMatch(/对话b/)
  expect(JSON.parse(disk[`${HOME}\\view.json`]!).tab).toBe('sessions')
})

test('新窗口沿用上次的页签；旧版存的“用量”转到合并后的那一页', async ($: any, on: any) => {
  const { clock } = engine(on, { [`${HOME}\\view.json`]: '{"tab":"usage","period":"week"}' })
  await open($, clock)
  expect(await paneText($)).toMatch(/今天每小时/)
})

// 换对话（/clear、/resume、/branch）没法在这里模拟：session.load 的结果只有引擎自己能给，靠真机测
test('取数失败：保留旧数，说一句中文；恢复后自动消失；从不同时跑两个进程', async ($: any, on: any) => {
  const { clock, world } = engine(on)
  await open($, clock)
  const before = await paneText($)
  expect(before).not.toMatch(/! 统计/)
  world.gather = 'timeout'
  await clock.advance(60_000)
  const after = await paneText($)
  expect(after).toMatch(/统计超时或没跑起来，显示的是.+的数/)
  expect(after).toMatch(/\$1\.00/)
  world.gather = 'crash'
  await board($, '刷新')
  await clock.advance(100)
  expect(await paneText($)).toMatch(/统计出错/)
  world.gather = 'ok'
  await board($, '刷新')
  await clock.advance(100)
  expect(await paneText($)).not.toMatch(/统计出错/)
  expect(world.most).toBe(1)

  // 连续失败后会越等越久，但手动刷新立刻就取
  world.gather = 'crash'
  await clock.advance(200_000)
  const count = world.gathers.length
  await board($, '刷新')
  await clock.advance(100)
  expect(world.gathers.length).toBe(count + 1)
})

test('空闲时半分钟取一次数；面板看不见时不取，心跳照写', async ($: any, on: any) => {
  const { clock, world, disk } = engine(on)
  await open($, clock)
  let count = world.gathers.length
  await clock.advance(120_000)
  expect(world.gathers.length - count).toBeGreaterThanOrEqual(3)
  expect(world.gathers.length - count).toBeLessThanOrEqual(5)
  world.isShown = false
  await clock.advance(10_000)
  count = world.gathers.length
  const { at } = beatOf(disk)
  await clock.advance(60_000)
  expect(world.gathers.length).toBe(count)
  expect(beatOf(disk).at).toBeGreaterThan(at + 40_000)
})

test('心跳：状态、额度、花费都有；关窗标成已关闭', async ($: any, on: any) => {
  const { clock, world, disk } = engine(on)
  await open($, clock)
  await $.turn.complete({ turnId: 't', answer: '好', durationMs: 1, isAborted: false, reason: 'answer' })
  await clock.advance(20_000)
  expect(beatOf(disk)).toMatchObject({ id: 'me', pid: 77, state: 'idle', usd: 1, startedAt: T0, context: { tokens: 92_000, limit: 180_000 }, limits: [{ kind: 'five_hour', percent: 72 }] })
  expect(Object.keys(disk).filter(x => x.endsWith('.tmp'))).toEqual([])
  world.status = 'waiting'
  await clock.advance(5000)
  expect(beatOf(disk).state).toBe('waiting')

  await $.session.end({ sessionId: 'me', reason: 'prompt_input_exit' })
  expect(beatOf(disk).closed).toBe(true)
})

test('额度读数的时刻是收到回复的时刻，不是轮询的时刻；引擎暂时不给时留着旧的', async ($: any, on: any) => {
  const { clock, world, disk } = engine(on)
  await open($, clock)
  // 还没收到过回复，说不清读数是什么时候的，不外传
  expect(beatOf(disk).limits).toEqual([])
  await $.turn.complete({ turnId: 't', answer: '好', durationMs: 1, isAborted: false, reason: 'answer' })
  await clock.advance(6000)
  const { seenAt } = beatOf(disk).limits[0]
  await clock.advance(60_000)
  expect(beatOf(disk).limits[0].seenAt).toBe(seenAt)
  world.limit = null
  await clock.advance(30_000)
  expect(beatOf(disk).limits[0]).toMatchObject({ percent: 72, seenAt })
})

test('子代理：没亲眼看到结束就不写结束时刻；引擎清掉后仍保留', () => {
  const a = { id: 'a', type: 't', text: '', label: '', model: '', tokens: 0, start: 1 }
  const running = mergeAgents([], [{ ...a, status: 'running' }], 10)
  expect(running[0]!.end).toBe(null)
  expect(mergeAgents(running, [{ ...a, status: 'completed' }], 20)[0]!.end).toBe(20)
  expect(mergeAgents([], [{ ...a, status: 'completed' }], 20)[0]!.end).toBe(null)
  expect(mergeAgents(running, [], 30)[0]).toMatchObject({ status: 'completed', end: 30 })
  expect(mergeAgents(mergeAgents(running, [], 30), [], 99)[0]!.end).toBe(30)
})

test('后台命令单独计数，结束通知一到就去掉', async ($: any, on: any) => {
  const { clock } = engine(on)
  await open($, clock)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'u', command: 'sleep 9', description: '后台等一会', run_in_background: true })
  await clock.advance(100)
  expect(await paneText($)).toMatch(/后台任务 ─+ 1 个在跑/)
  await $.prompt.submit({ text: '<task-notification><task-id>job1</task-id><status>completed</status></task-notification>', wait: false, origin: { kind: 'task-notification' } })
  expect(await paneText($)).not.toMatch(/后台任务/)
})

test('至少两轮涨幅才估还能聊几轮；压缩变小的那次不算', async ($: any, on: any) => {
  const { clock, world } = engine(on)
  await open($, clock)
  for (const tokens of [92_000, 96_000, 30_000]) {
    world.tokens = tokens
    await $.turn.complete({ turnId: `t${tokens}`, answer: '好', durationMs: 1, isAborted: false, reason: 'answer' })
    expect(await paneText($)).not.toMatch(/约.*轮/)
  }
  world.tokens = 36_000
  await $.turn.complete({ turnId: 't9', answer: '好', durationMs: 1, isAborted: false, reason: 'answer' })
  expect(await paneText($)).toMatch(/轮/)
})

test('自报花费：没变时更新时刻，变小或换了起点就重新记', () => {
  const one = extend([], 1, 10, 0)
  expect(extend(one, 1, 20, 0)).toEqual([{ usd: 1, at: 20, start: 0 }])
  expect(extend(one, 2, 20, 0)).toHaveLength(2)
  expect(extend(one, 0.5, 20, 0)).toEqual([{ usd: 0.5, at: 20, start: 0 }])
  expect(extend(one, 2, 20, 5)).toEqual([{ usd: 2, at: 20, start: 5 }])
  expect(extend(one, null, 20, 0)).toBe(one)
})

test('别的窗口一有变化，空闲窗口几秒内就重新取数', async ($: any, on: any) => {
  const other = `${HOME}\\beats\\b.5.json`
  const { clock, world, disk } = engine(on, { [other]: JSON.stringify({ id: 'b', state: 'idle', at: T0, limits: [], context: null }) })
  await open($, clock)
  await clock.advance(12_000)
  const count = world.gathers.length
  await clock.advance(5000)
  expect(world.gathers.length).toBe(count)
  disk[other] = disk[other]!.replace('idle', 'waiting')
  world.changedAt += 30_000
  await clock.advance(6000)
  expect(world.gathers.length).toBe(count + 1)
})

test('数字只用 K 和 M', () => {
  const pairs: [number, string][] = [[0, '0'], [999, '999'], [1000, '1K'], [2633, '2.6K'], [99_949, '99.9K'], [99_950, '100K'], [103_250, '103K'], [999_499, '999K'], [999_500, '1M'], [1_234_567, '1.2M'], [123_000_000, '123M'], [2_345_000_000, '2345M']]
  for (const [n, text] of pairs) expect(count(n)).toBe(text)
})

test('额度：写明几点重置；读数太旧就不写；5 小时那项缺了也不冒充没读过', () => {
  const H = 3_600_000
  const show = (list: Limit[], now = T0) => quotaVariants(readQuotas([list], now, 480), now, 46)[0]!().map(line => line.map(s => s.t).join('')).join('\n')
  const week = (seenAt: number): Limit => ({ kind: 'seven_day', percent: 2, resetsAt: T0 + 150 * H, seenAt })
  const fresh = show([{ kind: 'five_hour', percent: 4, resetsAt: T0 + 2 * H, seenAt: T0 }, week(T0)])
  expect(fresh).toMatch(/18:00 重置/)
  expect(fresh).toMatch(/12-30 22:00 重置/)
  expect(fresh).toMatch(/剩 6天6小时/)
  const old = show([week(T0 - 13 * H)])
  expect(old).toMatch(/旧读数/)
  expect(old).not.toMatch(/12-30|剩 /)
  expect(old).toMatch(/已重置/)
  expect(show([week(T0)])).toMatch(/暂无读数/)
  expect(clockAt(T0 + 20 * H, T0, 480)).toBe('明天 12:00')
})

test('额度只在“本对话”；“全部对话”里清单和用量都在，矮窗口也不超高', async ($: any, on: any) => {
  const { clock } = engine(on)
  await open($, clock)
  expect(await paneText($)).toMatch(/额度/)
  await board($, '2')
  const text = await paneText($)
  expect(text).not.toMatch(/额度|重置|暂无读数/)
  expect(text).toMatch(/对话b/)
  expect(text).toMatch(/今天每小时/)
  expect(text).toMatch(/本周/)
  for (const width of [30, 46, 64]) for (let rows = 1; rows <= 70; rows++) {
    const { lines } = render({ tab: 'sessions', ledger: ledger(), live: null, now: T0, width, rows })
    expect(lines.length).toBeLessThanOrEqual(rows)
  }
})

test('重开窗口后，动作、子代理和待办从对话记录里补回；实时的优先', async ($: any, on: any) => {
  const { clock, world } = engine(on)
  world.recent = {
    tools: [{ id: 't1', name: 'Bash', target: '旧动作', status: 'completed', start: T0 - 5000, end: T0 - 1000 }],
    todos: [{ text: '旧待办', status: 'in_progress' }],
    agents: [{ id: 'a1', type: 'x', text: '旧子代理', label: '旧子代理', model: '', tokens: 0, status: 'completed', start: T0 - 90_000, end: T0 - 30_000 }],
  }
  await open($, clock)
  expect(await paneText($)).toMatch(/旧子代理[^]*旧动作|旧动作[^]*旧子代理/)
  expect(await paneText($)).toMatch(/旧待办/)
  world.agents = [{ id: 'a1', type: 'x', description: '又跑起来了', label: '又跑起来了', model: '', tokenCount: 0, status: 'running', startTime: T0 }]
  await clock.advance(20_000)
  const text = await paneText($)
  expect(text).toMatch(/又跑起来了/)
  expect(text).not.toMatch(/旧子代理/)
})
