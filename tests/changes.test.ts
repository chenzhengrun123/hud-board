import { expect, test } from 'claude-code/testing'

import { addEdit, changesOf, compare, editOf, fingerprint, newRound } from '../hooks/changes'
import { engine, NOGIT, open, paneText } from './engine'

test('逐行比对算出净增减', () => {
  const of = (a: string, b: string, steps?: number) => { const r = compare(fingerprint(a)!, fingerprint(b)!, steps); return [r.added, r.removed, r.isRough] }
  expect(of('a\nb\nc\n', 'a\nx\nc\nd\n')).toEqual([2, 1, false])
  expect(of('a\r\nb\r\n', 'a\nb')).toEqual([0, 0, false])
  expect(of('', 'a\nb\n')).toEqual([2, 0, false])
  expect(of('1\n2\n3\n4\n5\n6', '6\n5\n4\n3\n2\n1\n0', 2)).toEqual([1, 0, true])
  expect(fingerprint('a\0b')).toBe(null)
  // 随机改动和最长公共子序列的结果一致
  let seed = 7
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  for (let round = 0; round < 200; round++) {
    const [a, b] = [0, 0].map(() => Array.from({ length: next(14) }, () => next(4))) as [number[], number[]]
    const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) best[i]![j] = a[i - 1] === b[j - 1] ? best[i - 1]![j - 1]! + 1 : Math.max(best[i - 1]![j]!, best[i]![j - 1]!)
    const same = best[a.length]![b.length]!
    expect(compare(a, b)).toEqual({ added: b.length - same, removed: a.length - same, isRough: false })
  }
})

test('失败、被拒、只送审的编辑不算', () => {
  const ok = { filePath: 'E:\\p\\a.ts', originalFile: 'a\n', structuredPatch: [{ lines: ['-a', '+b', '+c'] }] }
  expect(editOf('Edit', { result: ok })).toEqual({ path: 'E:\\p\\a.ts', isNew: false, before: 'a\n', added: 2, removed: 1 })
  expect(editOf('Edit', { result: 'String not found', isError: true })).toBe(null)
  expect(editOf('Edit', { deny: '不允许' })).toBe(null)
  expect(editOf('Edit', { result: { ...ok, staged: true } })).toBe(null)
  expect(editOf('NotebookEdit', { result: { notebook_path: 'a.ipynb', error: '坏了', original_file: '', updated_file: '' } })).toBe(null)
  expect(editOf('NotebookEdit', { result: { notebook_path: 'a.ipynb', original_file: 'x\ny', updated_file: 'x\nz\ny' } })).toMatchObject({ added: 1, removed: 0 })
  expect(editOf('Write', { result: { type: 'create', filePath: 'b.ts', content: 'x\ny\n', structuredPatch: [], originalFile: null } })).toMatchObject({ isNew: true, added: 2, removed: 0 })
})

test('同一文件不分斜杠和大小写合并；拿不到原文时累加并标“约”', () => {
  const round = { ...newRound(), cwd: 'E:\\p' }
  const edit = { isNew: false, before: null, added: 3, removed: 1 }
  addEdit(round, { ...edit, path: 'E:\\p\\src\\a.ts' }, false)
  expect(changesOf(round)).toMatchObject({ total: 1, isRough: false })
  addEdit(round, { ...edit, path: 'e:/p/src/a.ts' }, true)
  expect(changesOf(round)).toMatchObject({ total: 1, added: 6, removed: 2, isRough: true, files: [{ path: 'src/a.ts', by: 'agent' }] })
  // 原文是空文件不等于拿不到原文
  addEdit(round, { ...edit, path: 'E:\\p\\b.ts', before: '' }, false).now = fingerprint('1\n2\n')
  expect(changesOf(round).files[0]).toMatchObject({ path: 'b.ts', added: 2, removed: 0, isRough: false })
})

test('仓库就在盘符根目录时，编辑和 git 对比仍合并成一个文件', () => {
  const round = { ...newRound({ root: 'E:/', head: 'a', files: {} }), cwd: 'E:\\', hasCommand: true }
  addEdit(round, { path: 'E:\\a.ts', isNew: false, before: '1\n', added: 1, removed: 0 }, false)
  round.git = { seq: round.seq, root: 'E:/', changes: [{ path: 'a.ts', kind: 'edit', added: 2, removed: 0, isRough: false }] }
  expect(changesOf(round)).toMatchObject({ total: 1, added: 2, files: [{ path: 'a.ts', by: 'main' }] })
})

let id = 0
const edit = (file: string, a: string, b: string, agentId?: string) => ({ tool: 'Edit', tool_use_id: `u${++id}`, file_path: `E:\\p\\${file}`, old_string: a, new_string: b, ...(agentId ? { agentId } : {}) })
const bash = (command: string) => ({ tool: 'Bash', tool_use_id: `u${++id}`, command })

test('一轮的完整过程：多次编辑、新建、失败、子代理，新一轮清空', async ($: any, on: any) => {
  const disk: Record<string, string> = { 'E:\\p\\a.ts': '1\n2\n3\n', 'E:\\p\\b.ts': 'x\n' }
  const { clock, world } = engine(on, disk, NOGIT)
  await open($, clock)
  await $.turn.start({ text: '改一下', turnId: 't1' })
  await clock.advance(100)
  await $.tool.call(edit('a.ts', '2', '2a\n2b'))
  await $.tool.call(edit('a.ts', '2b', '2c\n2d'))
  await $.tool.call(edit('a.ts', '没有的内容', 'x'))
  await $.tool.call(edit('b.ts', '不存在', 'x'))
  await $.tool.call({ tool: 'Write', tool_use_id: 'w', file_path: 'E:\\p\\src\\新.ts', content: 'a\nb\n' })
  await $.tool.call(edit('src\\新.ts', 'b', 'b\nc', 'agent-1'))
  await clock.advance(3000)
  let text = await paneText($)
  expect(text).toMatch(/2 个 \+6 -1/)
  expect(text).toMatch(/改 a\.ts +\+3 -1/)
  expect(text).toMatch(/新 ◆ src\/新\.ts +\+3\n/)
  expect(text).not.toMatch(/改 b\.ts/)
  expect(world.git).toBe(1)
  await $.turn.complete({ turnId: 't1', answer: '好', durationMs: 1, isAborted: false, reason: 'answer' })
  await clock.advance(3000)

  // 后台任务通知带起的回合是上一轮的延续
  await $.prompt.submit({ text: '<task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await $.turn.start({ text: '<task-notification>', turnId: 't2' })
  await clock.advance(1000)
  expect(await paneText($)).toMatch(/本轮改动/)

  await $.prompt.submit({ text: '问个问题', wait: false, origin: { kind: 'composer' } })
  await $.turn.start({ text: '问个问题', turnId: 't3' })
  await clock.advance(1000)
  text = await paneText($)
  expect(text).toMatch(/上次改动/)
  expect(text).toMatch(/本轮还没有改动记录/)
  await $.tool.call(edit('b.ts', 'x', 'y'))
  await clock.advance(3000)
  text = await paneText($)
  expect(text).toMatch(/本轮改动/)
  expect(text).toMatch(/1 个 \+1 -1/)
  // 改回原样，净增减为零，不再列出
  await $.tool.call(edit('b.ts', 'y', 'x'))
  await clock.advance(3000)
  expect(await paneText($)).toMatch(/本轮改动 ─+ 还没有记录/)
})

test('非 git 目录：编辑过的文件被命令再改也算进净增减，并写明命令看不到', async ($: any, on: any) => {
  const { clock } = engine(on, { 'E:\\p\\a.ts': '1\n2\n' }, NOGIT)
  await open($, clock)
  await $.turn.start({ text: '改', turnId: 't1' })
  await clock.advance(100)
  await $.tool.call(edit('a.ts', '2', '2b'))
  await $.tool.call(bash('ls'))
  await clock.advance(3000)
  expect(await paneText($)).not.toMatch(/命令改的/)
  await $.tool.call(bash('sed'))
  await clock.advance(3000)
  const text = await paneText($)
  expect(text).toMatch(/a\.ts +\+2\n/)
  expect(text).toMatch(/不是 git 项目/)
})

test('git 项目：命令改的文件由对比补上；没赶上记起点就标明', async ($: any, on: any) => {
  const { clock, world } = engine(on, { 'E:\\p\\a.ts': '1\n2\n' }, {
    start: { root: 'E:/p', head: 'abc', files: {} },
    end: { changes: [{ path: 'gen/out.txt', kind: 'new', added: 9, removed: 0, isRough: false }, { path: 'a.ts', kind: 'edit', added: 4, removed: 2, isRough: false }] },
  })
  await open($, clock)
  await $.turn.start({ text: '改', turnId: 't1' })
  await clock.advance(100)
  await $.tool.call(edit('a.ts', '2', '2b'))
  await clock.advance(3000)
  expect(world.git).toBe(1)
  await $.tool.call(bash('make'))
  await clock.advance(3000)
  let text = await paneText($)
  expect(text).toMatch(/2 个 \+13 -2/)
  expect(text).toMatch(/新 ❯ gen\/out\.txt +\+9\n/)
  expect(text).toMatch(/改 a\.ts +\+4 -2/)
  await $.turn.start({ text: '再来', turnId: 't2' })
  await $.tool.call(bash('make'))
  await $.tool.call(edit('a.ts', '1', '0'))
  await clock.advance(3000)
  text = await paneText($)
  expect(text).toMatch(/没赶上记录/)
  expect(text).not.toMatch(/out\.txt/)
})

test('git 对比超过时限：标明没统计，这个会话里不再反复去试', async ($: any, on: any) => {
  const { clock, world } = engine(on, {}, { start: 'timeout', end: null })
  await open($, clock)
  for (const turnId of ['t1', 't2']) {
    await $.turn.start({ text: '跑', turnId })
    await clock.advance(100)
    await $.tool.call({ tool: 'Write', tool_use_id: turnId, file_path: `E:\\p\\${turnId}.ts`, content: 'a\n' })
    await $.tool.call(bash('make'))
    await clock.advance(3000)
    expect(await paneText($)).toMatch(/仓库太大/)
  }
  expect(world.git).toBe(1)
})
