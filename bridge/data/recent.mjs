// 从对话记录里找回本对话最近的工具、待办和子代理：重开或恢复窗口后，内存里的已经没了。
// 只读；只取名称、说明和时间，不取正文，也不写进缓存。
import fs from 'node:fs'
import path from 'node:path'

const STEP = 1 << 20
const MOST = 8 * STEP
const TOOLS = 10
const AGENTS = 12
/** 没写“已结束”的子代理，记录超过这么久没动就当作停了 */
const QUIET = 2 * 60_000

const str = x => (typeof x === 'string' ? x : '')
const stateOf = x => (x === 'completed' || x === 'in_progress' ? x : 'pending')

/** 文件里 from 到 to 的内容 */
function slice(file, from, to) {
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(Math.max(0, to - from))
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, from))
  } finally { fs.closeSync(fd) }
}

function parse(text) {
  const tools = new Map()
  let todos = []
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    // 请求存档行（api-request-blob）会把同一次调用再写一遍且没有时间，只认正式的对话行
    if ((row.type !== 'assistant' && row.type !== 'user') || row.isSidechain || !Array.isArray(row.message?.content)) continue
    const at = Date.parse(row.timestamp)
    for (const x of row.message.content) {
      if (x.type === 'tool_use') {
        const args = x.input ?? {}
        // 与 hooks/live.ts 的 noteTool 同一顺序
        const target = [args.description, args.file_path, args.notebook_path, args.query, args.pattern, args.skill, args.url, args.subject, args.command].map(str).find(t => t !== '') ?? ''
        tools.set(x.id, { id: x.id, name: str(x.name), target: target.slice(0, 200), start: at, args })
      }
      const tool = x.type === 'tool_result' ? tools.get(x.tool_use_id) : undefined
      if (!tool) continue
      tool.end = at
      tool.status = x.is_error ? 'error' : 'completed'
      if (x.is_error) continue
      const { args } = tool
      if (tool.name === 'TodoWrite' && Array.isArray(args.todos)) todos = args.todos.map((t, i) => ({ id: String(i), text: str(t.content), status: stateOf(t.status) }))
      const made = tool.name === 'TaskCreate' ? row.toolUseResult?.task : undefined
      if (made?.id) todos = [...todos.filter(t => t.id !== String(made.id)), { id: String(made.id), text: str(made.subject), status: 'pending' }]
      if (tool.name === 'TaskUpdate') {
        todos = args.status === 'deleted' ? todos.filter(t => t.id !== args.taskId)
          : todos.map(t => (t.id === args.taskId ? { ...t, text: str(args.subject) || t.text, status: args.status === undefined ? t.status : stateOf(args.status) } : t))
      }
    }
  }
  const done = [...tools.values()].filter(t => t.end !== undefined && Number.isFinite(t.start) && Number.isFinite(t.end))
  return { tools: done.slice(-TOOLS).reverse().map(({ id, name, target, status, start, end }) => ({ id, name, target, status, start, end })), todos }
}

function agentsOf(dir, now) {
  if (!fs.existsSync(dir)) return []
  const files = fs.readdirSync(dir).flatMap(name => {
    const id = /^agent-([\w-]+)\.jsonl$/.exec(name)?.[1]
    const stat = id && fs.statSync(path.join(dir, name), { throwIfNoEntry: false })
    return stat ? [{ id, file: path.join(dir, name), end: Math.round(stat.mtimeMs), size: stat.size }] : []
  }).sort((a, b) => b.end - a.end).slice(0, AGENTS)
  return files.flatMap(({ id, file, end, size }) => {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${id}.meta.json`), 'utf8'))
      // 刚刚还在写的，由引擎的实时数据负责
      if (!meta.finished && now - end < QUIET) return []
      // 开头几条附件带的是主对话的旧时刻，从第一条任务说明算起
      const first = slice(file, 0, Math.min(size, STEP)).split('\n').map(line => { try { return JSON.parse(line) } catch { return null } }).find(x => x?.type === 'user')
      const start = Date.parse(first?.timestamp ?? '')
      if (!Number.isFinite(start)) return []
      const text = str(meta.description)
      return [{ id, type: str(meta.agentType), text, label: text, model: str(meta.model), tokens: 0, status: meta.finished ? 'completed' : 'killed', start, end }]
    } catch { return [] }
  }).sort((a, b) => a.start - b.start)
}

export function recent({ configDir, sessionId }, now = Date.now()) {
  const none = { tools: [], todos: [], agents: [] }
  if (!/^[\w-]+$/.test(sessionId ?? '')) return none
  const root = path.join(configDir, 'projects')
  // 同一编号可能在两个项目目录里都有，取最近写过的
  const found = fs.readdirSync(root).flatMap(name => {
    const file = path.join(root, name, `${sessionId}.jsonl`)
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    return stat ? [{ file, size: stat.size, at: stat.mtimeMs }] : []
  }).sort((a, b) => b.at - a.at)[0]
  if (!found) return none
  let result
  for (let size = STEP; ; size *= 2) {
    const from = Math.max(0, found.size - size)
    const text = slice(found.file, from, found.size)
    result = parse(from > 0 ? text.slice(text.indexOf('\n') + 1) : text)
    if (from === 0 || result.tools.length >= TOOLS || size >= MOST) break
  }
  return { ...result, agents: agentsOf(path.join(found.file.slice(0, -'.jsonl'.length), 'subagents'), now) }
}
