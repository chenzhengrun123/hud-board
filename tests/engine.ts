import { mock } from 'claude-code/testing'

import type { Ledger, SessionRow, Usage } from '../types'

// 测试共用：一个假的引擎、磁盘和取数进程
export const T0 = Date.parse('2026-12-24T08:00:00Z')
const NONE: Usage = { input: 0, output: 0, read: 0, write: 0, requests: 0, usd: 0, unpriced: [] }
const SOME: Usage = { ...NONE, input: 1000, output: 2000, read: 90_000, write: 7000, requests: 3, usd: 1.5 }
const row = (id: string, over: Partial<SessionRow>): SessionRow => ({
  id, title: `对话${id}`, project: 'p', cwd: 'E:\\p', model: 'claude-opus-5-6', state: 'idle', lastAt: T0, isSelf: false, context: { tokens: 50_000, limit: 100_000 }, agentsRunning: 0, today: SOME, total: SOME, ...over,
})
export const ledger = (): Ledger => ({
  at: T0, since: T0, limits: [], windows: { fiveHour: SOME, sevenDay: SOME }, today: SOME, yesterday: NONE, week: SOME, month: SOME, all: SOME,
  self: { main: SOME, agents: NONE, total: SOME, turn: SOME, turnStartedAt: T0, models: [{ ...SOME, model: 'claude-opus-5-6', tps: null }], compactions: 0 },
  sessions: [row('me', { isSelf: true }), row('b', {})], models: { today: [{ ...SOME, model: 'claude-opus-5-6', tps: null }], week: [], month: [] },
  hours: new Array<number>(24).fill(0), days: [], warnings: [], selfUsd: { value: 1, source: 'reported', at: T0 }, unlogged: { self: 0, all: 0, counted: 0, skipped: 0 }, offsetMinutes: 480,
})

export type Git = { start: unknown; end: unknown }
export const NOGIT: Git = { start: { reason: 'nogit' }, end: { reason: 'nogit' } }
export function engine(on: any, disk: Record<string, string> = {}, git: Git = NOGIT) {
  const clock = mock.clock(on, { now: T0 })
  // 测试可以随时改这里，模拟引擎读数、窗口和取数结果的变化
  const world = { git: 0, gathers: [] as any[], running: 0, most: 0, gather: 'ok' as 'ok' | 'timeout' | 'crash', isShown: true, status: 'idle', tokens: 92_000, limit: 72 as number | null, agents: [] as any[], changedAt: T0, recent: undefined as Ledger['recent'] }
  on('command.register', () => ({ value: { command: 'board' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [{ id: 'hud-board', isPlaced: true, isShown: world.isShown }] }))
  on('ui.log', () => ({ value: undefined }))
  on('env.get', (_: any, e: any) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? 'C:/cfg' : undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
  on('session.state', () => ({}))
  on('session.measure', () => ({}))
  on('session.id', () => ({ value: 'me' }))
  on('session.model', () => ({ value: 'claude-opus-5-6' }))
  on('session.cwd', () => ({ value: 'E:\\p' }))
  on('session.info', () => ({ value: { transcriptPath: 'C:/cfg/projects/p/me.jsonl', state: { status: world.status } } }))
  on('session.usage', () => ({ value: {
    startedAt: T0, cost: { usd: 1 }, rateLimits: world.limit === null ? [] : [{ kind: 'five_hour', percentUsed: world.limit, resetsAt: new Date(T0 + 3_600_000).toISOString() }],
    context: { tokens: world.tokens, window: 200_000, percent: 46, breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 180_000, categories: [] } },
  } }))
  on('agent.list', () => ({ value: world.agents }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('turn.start', (_: any, e: any) => { world.status = 'busy'; return { turnId: e.turnId } })
  on('turn.complete', (_: any, e: any) => { world.status = 'idle'; return { text: e.answer } })
  on('classic.Stop', () => ({}))
  on('fs.exists', (_: any, e: any) => ({ value: e.path in disk }))
  on('fs.stat', (_: any, e: any) => ({ value: { kind: 'file', size: disk[e.path]!.length, mtimeMs: 0, isLink: false, version: 1 } }))
  on('fs.read', (_: any, e: any) => { if (!(e.path in disk)) throw new Error('没有这个文件'); return { value: disk[e.path] } })
  on('fs.write', (_: any, e: any) => { disk[e.path] = e.text; return { value: undefined } })
  on('fs.rename', (_: any, e: any) => { disk[e.to] = disk[e.from]!; delete disk[e.from]; return { value: undefined } })
  on('fs.list', (_: any, e: any) => ({ value: Object.keys(disk).filter(x => x.startsWith(`${e.path}\\`)).map(x => ({ name: x.slice(e.path.length + 1), kind: 'file', mtimeMs: world.changedAt })) }))
  on('process.run', async (_: any, e: any) => {
    world.most = Math.max(world.most, ++world.running)
    try {
      for (let i = 0; i < 20; i++) await null
      const input = JSON.parse(e.init.stdin)
      if (e.argv[1].endsWith('gather.mjs')) {
        world.gathers.push(input)
        if (world.gather === 'timeout') throw new Error('timed out')
        if (world.gather === 'crash') return { value: { exitCode: 1, stdout: '', stderr: '坏了' } }
        return { value: { exitCode: 0, stdout: JSON.stringify({ ppid: 77, ledger: { ...ledger(), recent: world.recent }, ...(input.cwd ? { branch: { name: 'main', isDirty: true, added: 5, removed: 6 } } : {}) }), stderr: '' } }
      }
      world.git++
      if (git.start === 'timeout') throw new Error('timed out')
      return { value: { exitCode: 0, stdout: JSON.stringify(input.root ? git.end : git.start), stderr: '' } }
    } finally { world.running-- }
  })
  on('tool.call', (_: any, e: any) => {
    if (e.tool === 'Bash') {
      if (e.command === 'sed') disk['E:\\p\\a.ts'] = '1\n2\n3\n4\n'
      return e.command === 'ls' ? { result: {}, isReadOnly: true } : { result: e.run_in_background ? { backgroundTaskId: 'job1' } : {} }
    }
    const before = disk[e.file_path]
    if (e.tool === 'Write') {
      disk[e.file_path] = e.content
      return { result: { type: before === undefined ? 'create' : 'update', filePath: e.file_path, content: e.content, originalFile: before ?? null, structuredPatch: [] } }
    }
    if (!before?.includes(e.old_string)) return { result: 'String to replace not found', isError: true }
    disk[e.file_path] = before.replace(e.old_string, e.new_string)
    return { result: { filePath: e.file_path, originalFile: before, structuredPatch: [{ lines: [...e.old_string.split('\n').map((x: string) => `-${x}`), ...e.new_string.split('\n').map((x: string) => `+${x}`)] }] } }
  })
  return { clock, world, disk }
}

export const PANE = {
  plugin: 'hud-board', component: 'Pane', requestId: 'hud-board', surface: 'terminal',
  props: { title: 'HUD', isFocused: false, bodyColumns: 46, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const
export async function paneText($: any): Promise<string> {
  const ui = await $.ui.mount(PANE)
  const all = await ui.findAll({ type: 'Text' })
  await ui.unmount()
  return all.map((x: any) => x.text).join('\n')
}
export const open = async ($: any, clock: any) => {
  await $.session.start({ cwd: 'E:\\p', surface: 'terminal', isInteractive: true })
  await clock.advance(20_000)
}
