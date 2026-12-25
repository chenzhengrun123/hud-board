// 数据类型。前半部分照抄 CONTRACT.md；后半部分是本窗口的实时数据。

export type Usage = { input: number; output: number; read: number; write: number; requests: number; usd: number | null; unpriced: string[] }
export type ModelUsage = Usage & { model: string; tps: number | null }
/** expired：引擎判断读数之后已经重置过，percent 是上个窗口的。seenAt 必须是“这个数真正从回复里来的时刻”，不能写成轮询时刻，否则旧读数会冒充新的 */
export type Limit = { kind: string; percent: number; resetsAt: number | null; seenAt: number; expired?: true }
export type SessionState = 'working' | 'waiting' | 'idle' | 'closed'
export type SessionRow = {
  id: string; title: string; project: string; cwd: string; model: string
  state: SessionState
  lastAt: number; isSelf: boolean
  /** 含有从别的对话复制来的旧记录 */
  isFork?: true
  context: { tokens: number; limit: number } | null
  agentsRunning: number
  today: Usage; total: Usage
}
export type Ledger = {
  at: number; since: number | null
  limits: Limit[]
  windows: { fiveHour: Usage | null; sevenDay: Usage | null }
  today: Usage; yesterday: Usage; week: Usage; month: Usage; all: Usage
  self: { main: Usage; agents: Usage; total: Usage; turn: Usage; turnStartedAt: number | null; models: ModelUsage[]; compactions: number } | null
  sessions: SessionRow[]
  /** 清单里各行的今日用量有重复计算；为 false 时即使有分支也不必提示 */
  rowsOverlap?: boolean
  models: { today: ModelUsage[]; week: ModelUsage[]; month: ModelUsage[] }
  hours: number[]
  days: { date: string; tokens: number; usd: number | null }[]
  warnings: string[]
  /** 本对话花费：reported 是 Claude Code 自己报的（含没写进记录的后台请求），log 是按记录算的 */
  selfUsd: { value: number | null; source: 'reported' | 'log'; at: number | null }
  /** 没写进记录的后台请求约花了多少，不含在上面各项里；skipped 是算不出差额、没包括进来的对话数 */
  unlogged: { self: number | null; all: number | null; counted: number; skipped: number }
  /** 由合成层（bridge\gather.mjs）提供：本机时区相对 UTC 的偏移，单位分钟，中国为 480。
   *  界面不能自己算，会话里的 TZ 是洛杉矶。没有时“今天每小时”不标当前小时，其余照常 */
  offsetMinutes?: number
  /** 从对话记录里找回的本对话最近的工具（新的在前）、待办和子代理（早的在前），重开窗口后用来补齐 */
  recent?: { tools: Tool[]; todos: Todo[]; agents: Agent[] }
}

export type Agent = {
  id: string
  type: string
  text: string
  /** 正在做什么；没有进度时和 text 相同 */
  label: string
  model: string
  tokens: number
  status: 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed'
  start: number
  end: number | null
}
export type Job = { id: string; text: string }
export type Tool = { id: string; name: string; target: string; status: 'running' | 'completed' | 'error'; start: number; end: number | null }
export type Todo = { text: string; status: 'pending' | 'in_progress' | 'completed' }
export type Category = { id: string; name: string; tokens: number }

/** 下面两个与 hud-board-dev 的“本轮改动”一致，可直接把它的 Changes 传进来 */
export type Change = {
  path: string; full: string; kind: 'new' | 'edit' | 'delete'; by: 'main' | 'agent' | 'command'
  added: number | null; removed: number | null; isRough: boolean
}
export type Changes = {
  files: Change[]
  total: number
  added: number
  removed: number
  isRough: boolean
  commands: 'none' | 'checked' | 'pending' | 'late' | 'nogit' | 'slow' | 'failed'
  isOld: boolean
}

export type LiveContext = {
  tokens: number
  /** 真正的上限：开了自动压缩就是压缩点，否则是整个窗口（用 text.ts 的 contextLimit 算） */
  limit: number
  window: number
  /** limit 是不是自动压缩点 */
  isCompactPoint: boolean
  /** 最近几轮平均每轮让上下文涨多少；数不出来为 null，界面就只写剩多少 */
  perTurn: number | null
  categories: Category[]
}
export type Live = {
  title: string
  model: string
  startedAt: number
  state: 'working' | 'waiting' | 'idle'
  branch: { name: string; isDirty: boolean; added: number; removed: number } | null
  context: LiveContext | null
  limits: Limit[]
  /** 提示缓存的过期时刻 */
  cacheUntil: number | null
  agents: Agent[]
  jobs: Job[]
  changes: Changes | null
  todos: Todo[]
  tools: Tool[]
}

export type Tab = 'self' | 'sessions'
export type Period = 'today' | 'week' | 'month'

/** t 文字，c 颜色，b 加粗，bg 底色，k 点击目标（同一行相同 k 的相邻几段是一个按钮） */
export type Seg = { t: string; c?: string; b?: boolean; bg?: string; k?: string }
export type Line = Seg[]
/** key 全局唯一，可直接当 Button 的 key；from/to 是列号，左闭右开 */
export type Hit = { key: string; row: number; from: number; to: number; action: Action }
export type Action = { kind: 'tab'; tab: Tab } | { kind: 'session'; id: string } | { kind: 'period'; period: Period }

export type Input = {
  tab: Tab
  ledger: Ledger | null
  live: Live | null
  now: number
  width: number
  rows: number
  /** “按模型”看哪一段，默认今天 */
  period?: Period
  /** 全部对话页展开看详情的那个对话 */
  openId?: string | null
  /** 全部对话页往下滚了几个对话 */
  skip?: number
}
/** maxSkip 是还能往下滚到第几个，滚动时用它封顶 */
export type Output = { lines: Line[]; hits: Hit[]; maxSkip: number }

// —— 以下是插件自己用的，不来自界面 ——
/** git 对比得出的一个文件；path 相对仓库根目录。行数为 null 表示数不出来（太大或不是文本） */
export type GitChange = Pick<Change, 'path' | 'kind' | 'added' | 'removed' | 'isRough'>
/** 回合开始时的 git 状态：lines 是每行的指纹，不是原文 */
export type Snapshot = { root: string; head: string | null; files: Record<string, { size: number; mtime: number; lines: number[] | null } | null> }
export type Baseline = Snapshot | 'pending' | 'late' | 'nogit' | 'slow' | 'failed'

/** 引擎直接给的读数 */
export type Reading = Pick<Live, 'model' | 'startedAt' | 'context' | 'limits' | 'cacheUntil'> & { usd: number | null }
/** 某一刻 Claude Code 自报的累计花费；start 是从何时开始累计 */
export type Spent = { usd: number; at: number; start: number | null }
/** 待办要按编号更新，所以多记一个编号 */
export type Task = Todo & { id: string }
/** 每轮结束时上下文的大小，用来估算平均每轮涨多少 */
export type Growth = { last: number | null; steps: number[] }
export type View = { tab: Tab; period: Period; openId: string | null; skip: number }

declare module 'claude-code' {
  interface PluginState {
    'hud-board': {
      reading: Shaped<Reading | null>
      status: Live['state']
      agents: Shaped<Agent[]>
      jobs: Shaped<Job[]>
      tools: Shaped<Tool[]>
      tasks: Shaped<Task[]>
      growth: Shaped<Growth>
      changes: Shaped<Changes | null>
      branch: Shaped<Live['branch']>
      ledger: Shaped<Ledger | null>
      problem: string
      view: Shaped<View>
      now: number
    }
  }
}
