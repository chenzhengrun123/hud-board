import type { Baseline, Change, Changes, GitChange } from '../types'

// “本轮改动”的纯计算部分，不碰引擎；bridge/changes.mjs 也用这里的比对。
// 文件内容只换成每行一个数字的指纹留在内存里，不保存原文。
export type Lines = number[]

export function fingerprint(text: string): Lines | null {
  if (text.includes('\0')) return null
  const lines = text.replace(/^\ufeff/, '').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map(line => {
    let h = 0x811c9dc5
    const end = line.endsWith('\r') ? line.length - 1 : line.length
    for (let i = 0; i < end; i++) h = Math.imul(h ^ line.charCodeAt(i), 0x01000193)
    return h >>> 0
  })
}

export type Counts = { added: number | null; removed: number | null; isRough: boolean }

/** 逐行比对（Myers）；差异太大时改按“各种行各多了几行”估算，免得卡住。 */
export function compare(a: Lines, b: Lines, maxSteps = 1500): Counts {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let n = a.length
  let m = b.length
  while (n > start && m > start && a[n - 1] === b[m - 1]) { n--; m-- }
  n -= start
  m -= start
  if (n === 0 || m === 0) return { added: m, removed: n, isRough: false }
  const most = Math.min(n + m, maxSteps)
  const far = new Int32Array(2 * most + 3)
  for (let d = 0; d <= most; d++) {
    for (let k = -d; k <= d; k += 2) {
      const at = k + most + 1
      let x = k === -d || (k !== d && far[at - 1]! < far[at + 1]!) ? far[at + 1]! : far[at - 1]! + 1
      while (x < n && x - k < m && a[start + x] === b[start + x - k]) x++
      far[at] = x
      if (x >= n && x - k >= m) return { added: (d + m - n) / 2, removed: (d + n - m) / 2, isRough: false }
    }
  }
  const spare = new Map<number, number>()
  for (let i = 0; i < n; i++) spare.set(a[start + i]!, (spare.get(a[start + i]!) ?? 0) + 1)
  let same = 0
  for (let i = 0; i < m; i++) {
    const left = spare.get(b[start + i]!) ?? 0
    if (left > 0) { same++; spare.set(b[start + i]!, left - 1) }
  }
  return { added: m - same, removed: n - same, isRough: true }
}

/** 一次成功的编辑。before 为 null 表示工具没给原文（文件太大）。 */
export type Edit = { path: string; isNew: boolean; before: string | null; added: number | null; removed: number | null }

const counted = (patch: { lines: string[] }[]) => {
  const lines = patch.flatMap(x => x.lines)
  return { added: lines.filter(x => x.startsWith('+')).length, removed: lines.filter(x => x.startsWith('-')).length }
}

/** 从工具的真实结果里取改动；失败、被拒、只是送审没落盘的返回 null。 */
export function editOf(tool: string, ran: { result?: unknown; isError?: boolean; deny?: string }): Edit | null {
  if (ran.isError || ran.deny !== undefined || typeof ran.result !== 'object' || ran.result === null) return null
  const r = ran.result as Record<string, unknown>
  if (r.staged === true) return null
  const before = typeof r.originalFile === 'string' ? r.originalFile : null
  const patch = Array.isArray(r.structuredPatch) ? r.structuredPatch as { lines: string[] }[] : []
  if (tool === 'Edit' && typeof r.filePath === 'string')
    return { path: r.filePath, isNew: false, before, ...(patch.length > 0 ? counted(patch) : { added: null, removed: null }) }
  if (tool === 'Write' && typeof r.filePath === 'string') {
    if (r.type === 'create') return { path: r.filePath, isNew: true, before: '', added: fingerprint(String(r.content ?? ''))?.length ?? null, removed: 0 }
    return { path: r.filePath, isNew: false, before, ...(patch.length > 0 ? counted(patch) : before === null ? { added: null, removed: null } : { added: 0, removed: 0 }) }
  }
  if (tool === 'NotebookEdit' && typeof r.notebook_path === 'string' && !r.error) {
    const [a, b] = [fingerprint(String(r.original_file ?? '')), fingerprint(String(r.updated_file ?? ''))]
    return { path: r.notebook_path, isNew: false, before: String(r.original_file ?? ''), ...(a && b ? compare(a, b) : { added: null, removed: null }) }
  }
  return null
}

const slashes = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '')
/** Windows 路径不分大小写和斜杠方向，合并时按同一个算 */
export const keyOf = (path: string) => (/^[a-z]:/i.test(path) || path.startsWith('\\\\') ? slashes(path).toLowerCase() : slashes(path))
export const relative = (path: string, cwd: string) => (cwd !== '' && keyOf(path).startsWith(`${keyOf(cwd)}/`) ? slashes(path).slice(slashes(cwd).length + 1) : slashes(path))

type Entry = {
  path: string
  isNew: boolean
  byAgent: boolean
  /** 本轮第一次改之前的样子；拿不到原文为 null */
  base: Lines | null
  /** 磁盘上现在的样子；读不了为 null，文件没了为 'gone' */
  now: Lines | 'gone' | null
  /** 读到 now 时文件的大小和时间；没变就不重读 */
  stamp: string
  edits: number
  added: number | null
  removed: number | null
  isRough: boolean
  seq: number
}

/** 一轮的底账，只在内存里；面板看到的是 changesOf 算出来的结果。 */
export type Round = {
  cwd: string
  entries: Map<string, Entry>
  seq: number
  hasCommand: boolean
  baseline: Baseline
  git: { seq: number; root: string; changes: GitChange[] } | null
}
export const newRound = (baseline: Baseline = 'pending'): Round => ({ cwd: '', entries: new Map(), seq: 0, hasCommand: false, baseline, git: null })

const plus = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b)

export function addEdit(round: Round, edit: Edit, byAgent: boolean): Entry {
  const key = keyOf(edit.path)
  const old = round.entries.get(key)
  const entry: Entry = old
    ? { ...old, byAgent: old.byAgent || byAgent, edits: old.edits + 1, added: plus(old.added, edit.added), removed: plus(old.removed, edit.removed), stamp: '', seq: ++round.seq }
    : {
      path: edit.path, isNew: edit.isNew, byAgent, base: edit.before === null ? null : fingerprint(edit.before), now: null, stamp: '',
      edits: 1, added: edit.added, removed: edit.removed, isRough: false, seq: ++round.seq,
    }
  round.entries.set(key, entry)
  return entry
}

/** 面板重新加载后内存没了：把已显示的清单接回来，之后只能累加。 */
export function resume(shown: Changes | null): Round {
  const round = newRound('late')
  if (!shown || shown.isOld) return round
  round.hasCommand = shown.commands !== 'none'
  for (const f of [...shown.files].reverse())
    round.entries.set(keyOf(f.full), {
      path: f.full, isNew: f.kind === 'new', byAgent: f.by === 'agent', base: null, now: null, stamp: '', edits: 2, added: f.added, removed: f.removed, isRough: f.isRough, seq: ++round.seq,
    })
  return round
}

// 内容没变就不重算；同一个 now 只会配同一个 base
const nets = new WeakMap<Lines, Counts>()
function netOf(base: Lines, now: Lines) {
  const net = nets.get(now) ?? compare(base, now)
  nets.set(now, net)
  return net
}

type Row = Change & { seq: number }
function rowOf(e: Entry, cwd: string): Row | null {
  const row = { path: relative(e.path, cwd), full: e.path, by: e.byAgent ? 'agent' as const : 'main' as const, seq: e.seq }
  if (e.now === 'gone') return e.isNew ? null : { ...row, kind: 'delete', added: 0, removed: e.base?.length ?? null, isRough: false }
  const kind = e.isNew ? 'new' as const : 'edit' as const
  if (e.base && e.now) {
    const net = netOf(e.base, e.now)
    return kind === 'edit' && net.added === 0 && net.removed === 0 ? null : { ...row, kind, ...net }
  }
  return { ...row, kind, added: e.added, removed: e.removed, isRough: e.isRough || e.edits > 1 }
}

export const KEEP = 50
export function changesOf(round: Round): Changes {
  const rows = new Map<string, Row>()
  for (const [key, entry] of round.entries) {
    const row = rowOf(entry, round.cwd)
    if (row) rows.set(key, row)
  }
  // git 对比从本轮开始算起，比单次编辑更全；但对比之后又改过的，以编辑结果为准
  for (const c of round.git?.changes ?? []) {
    const full = `${slashes(round.git!.root)}/${c.path}`
    const old = round.entries.get(keyOf(full))
    if (old && old.seq > round.git!.seq) continue
    rows.set(keyOf(full), { path: relative(full, round.cwd), full, kind: c.kind, added: c.added, removed: c.removed, isRough: c.isRough, by: old ? old.byAgent ? 'agent' : 'main' : 'command', seq: old?.seq ?? 0 })
  }
  const files = [...rows.values()].sort((a, b) => b.seq - a.seq)
  return {
    files: files.slice(0, KEEP).map(({ seq, ...x }) => x),
    total: files.length,
    added: files.reduce((n, x) => n + (x.added ?? 0), 0),
    removed: files.reduce((n, x) => n + (x.removed ?? 0), 0),
    isRough: files.some(x => x.isRough || x.added === null || x.removed === null),
    commands: !round.hasCommand ? 'none' : typeof round.baseline === 'string' ? round.baseline : round.git ? 'checked' : 'pending',
    isOld: false,
  }
}
