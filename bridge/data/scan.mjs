// 增量读取对话记录。只读 projects 下的 .jsonl；缓存里只有数字、时间、模型名、目录和标题。
import fs from 'node:fs'
import path from 'node:path'
import { modelName } from './prices.mjs'
import { hash, readJson, sleep, sweep, tryLock, writeText } from './store.mjs'

const VERSION = 3
const CHUNK = 16 * 1024 * 1024
const FOLD = 256 * 1024
const LOCK_WAIT = 8000
const COSTS = 20

// 一次请求在缓存里是一个数组，下面是各列的含义
export const R = { key: 0, at: 1, model: 2, input: 3, output: 4, read: 5, write5m: 6, write1h: 7, searches: 8, flags: 9, genMs: 10, block: 11, end: 12 }
export const FAST = 1, US = 2, BATCH = 4, SIDE = 8, NO_SPLIT = 16

const emptyEntry = () => ({
  size: 0, mtime: 0, off: 0, head: '', tail: '', session: '', agent: false, cwd: '', titles: {}, first: 0, last: 0,
  model: '', turn: 0, compactions: 0, bad: 0, begun: 0, born: 0, clock: 0, costs: [], models: [], reqs: [],
})

// ── 哪些行算“用户发起的提问” ──────────────────────────────
// 新版记录有明确标记，以标记为准；旧版没有标记的，再看开头是不是已知的非用户内容。
const NOT_TYPED = /^\s*(<(task-notification|local-command-|command-name|bash-|system-reminder|teammate-message|agent-message|cross-session-message)|\[Request interrupted|This session is being continued)/
export function promptText(row) {
  if (row.type !== 'user' || row.isSidechain || row.agentId || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly || row.queueTranscriptOnly) return null
  if (row.toolUseResult !== undefined || row.sourceToolAssistantUUID) return null
  if (row.rowSource === 'harness' || row.rowSource === 'local' || row.promptSource === 'system') return null
  if (row.turnOrigin && row.turnOrigin !== 'human') return null
  if (row.origin?.kind && row.origin.kind !== 'human') return null
  const content = row.message?.content
  if (Array.isArray(content) && content.some(one => one?.type === 'tool_result')) return null
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(one => one?.type === 'text').map(one => one.text).join(' ') : null
  if (text === null || (!row.turnOrigin && NOT_TYPED.test(text))) return null
  return text
}

export function shortTitle(text) {
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text)
  const plain = (command ? command[1] : text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
  return [...plain].slice(0, 30).join('')
}

const count = value => Number.isFinite(value) && value > 0 ? value : 0

function takeAssistant(entry, index, row) {
  const message = row.message
  const usage = message?.usage
  if (!usage || !message.model || message.model === '<synthetic>') return
  const at = Date.parse(row.timestamp)
  if (!Number.isFinite(at)) return
  const model = modelName(message.model)
  let slot = entry.models.indexOf(model)
  if (slot < 0) slot = entry.models.push(model) - 1
  if (!row.isSidechain) entry.model = model

  const write = count(usage.cache_creation_input_tokens)
  const hour = Math.min(write, count(usage.cache_creation?.ephemeral_1h_input_tokens))
  const split = write === 0 || (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) + hour === write
  const flags = (usage.speed === 'fast' ? FAST : 0) | (usage.inference_geo === 'us' ? US : 0) | (usage.service_tier === 'batch' ? BATCH : 0) |
    (row.isSidechain ? SIDE : 0) | (split ? 0 : NO_SPLIT)

  // 生成耗时：思考块和工具块各自带有计时；正文块没有，含正文块的请求不参与测速（记 -1）
  const blocks = Array.isArray(message.content) ? message.content : []
  const spent = blocks.length === 1 && blocks[0].type === 'thinking' ? row.thinkingDurationMs : blocks.length === 1 && blocks[0].type === 'tool_use' ? row.toolInputStreamMs : undefined
  const block = Number.isInteger(row.apiBlockIndex) ? row.apiBlockIndex : -1
  const ms = spent > 0 && block >= 0 ? Math.round(spent) : -1

  const key = hash(message.id ? `${message.id}|${row.requestId ?? ''}` : `row|${row.uuid}`)
  const fresh = [key, at, slot, count(usage.input_tokens), count(usage.output_tokens), count(usage.cache_read_input_tokens), write - hour, hour, count(usage.server_tool_use?.web_search_requests), flags, ms, block, at]
  const known = index.get(key)
  if (!known) { index.set(key, fresh); entry.reqs.push(fresh); return }
  // 同一内容块重复出现时不重复累加计时
  const genMs = known[R.genMs] < 0 || ms < 0 ? -1 : block > known[R.block] ? known[R.genMs] + ms : known[R.genMs]
  const last = Math.max(block, known[R.block])
  const end = Math.max(at, known[R.end])
  if (fresh[R.output] > known[R.output]) fresh.forEach((value, i) => { known[i] = value })
  known[R.genMs] = genMs
  known[R.block] = last
  known[R.end] = end
}

function takeRow(entry, index, row) {
  if (row.type === 'ai-title') { if (row.aiTitle) entry.titles.ai = shortTitle(row.aiTitle); return }
  if (row.type === 'custom-title') { if (row.customTitle) entry.titles.custom = shortTitle(row.customTitle); return }
  if (row.type === 'agent-name') { if (row.agentName) entry.titles.name = shortTitle(row.agentName); return }
  if (row.type === 'summary') { if (row.summary) entry.titles.summary = shortTitle(row.summary); return }
  if (row.type === 'cost-state') {
    // Claude Code 自报的累计花费。这行没有时间，只知道写在前后两行之间：lo 之后、hi 之前（0 表示后面还没有行）。
    // start 是它开始累计的时刻：恢复对话时沿用原值并接着累计；没有旧值可接时从 0 开始，start 也是新的
    if (Number.isFinite(row.totalCostUSD) && row.startTime > 0 && !row.hasUnknownModelCost) {
      entry.costs.push({ usd: row.totalCostUSD, start: row.startTime, lo: entry.clock, hi: 0 })
      if (entry.costs.length > COSTS) entry.costs.shift()
    }
    return
  }
  const at = Date.parse(row.timestamp)
  // 文件里第一个时间就是这个对话开始的时刻：分支出来的文件开头先写分支时刻，再接复制来的旧记录
  if (!entry.begun && at > 0) entry.begun = at
  if (at >= entry.clock) {
    for (const cost of entry.costs) if (!cost.hi) cost.hi = at
    entry.clock = at
  }
  if (row.type === 'system') { if (row.subtype === 'compact_boundary') entry.compactions++; return }
  if (row.type !== 'user' && row.type !== 'assistant') return
  if (!entry.session && row.sessionId) entry.session = row.sessionId
  if (!entry.cwd && row.cwd) entry.cwd = row.cwd
  if (Number.isFinite(at)) {
    if (!entry.first || at < entry.first) entry.first = at
    if (at > entry.last) entry.last = at
  }
  if (row.type === 'assistant') return takeAssistant(entry, index, row)
  if (entry.agent) return
  const text = promptText(row)
  if (text === null) return
  if (Number.isFinite(at)) entry.turn = at
  if (!entry.titles.first) entry.titles.first = shortTitle(text)
}

// 进程中途被杀会留下半行，后面的新记录可能直接接在它后面；尽量把后半截救回来
function rescue(line) {
  for (let from = line.indexOf('{"', 1); from > 0; from = line.indexOf('{"', from + 1)) {
    if (!/^\{"(parentUuid|type)":/.test(line.slice(from, from + 14))) continue
    try { return JSON.parse(line.slice(from)) } catch {}
  }
  return null
}

const SKIP = /^\{"type":"(api-request|file-history|queue-operation|last-prompt|mode|permission-mode|atis-latch|call-started|tools-used)/
function takeText(entry, index, text) {
  for (const raw of text.split('\n')) {
    if (raw.length < 3 || SKIP.test(raw)) continue
    // 断电可能留下一串 \0；文件开头可能有 BOM
    const line = raw.replace(/^[\0\uFEFF\s]+/, '')
    if (!line) continue
    let row
    try { row = JSON.parse(line) } catch { entry.bad++; row = rescue(line) }
    if (row && typeof row === 'object') try { takeRow(entry, index, row) } catch { entry.bad++ }
  }
}

function slice(fd, from, length) {
  const buffer = Buffer.allocUnsafe(length)
  let got = 0
  while (got < length) {
    const n = fs.readSync(fd, buffer, got, length - got, from + got)
    if (!n) break
    got += n
  }
  return buffer.subarray(0, got)
}
// 已读部分的头尾指纹，用来发现“大小没变或变大了，但其实换了内容”
const headOf = (fd, off) => hash(slice(fd, 0, Math.min(off, 512)))
const tailOf = (fd, off) => hash(slice(fd, Math.max(0, off - 512), Math.min(off, 512)))

function readFile(full, rel, old, stat) {
  const fd = fs.openSync(full, 'r')
  try {
    let entry = old
    if (!old || stat.size < old.off || (old.off && (headOf(fd, old.off) !== old.head || tailOf(fd, old.off) !== old.tail))) {
      entry = emptyEntry()
      const parts = rel.split('/')
      entry.agent = parts.length > 2 || /^agent-/.test(parts.at(-1))
      // 主对话以文件名为准，子代理以所在的会话目录为准；老版本放在外层的子代理，用行里的 sessionId
      entry.session = parts.length > 2 ? parts[1] : entry.agent ? '' : parts.at(-1).slice(0, -6)
    }
    entry.born = stat.birthtimeMs
    const index = new Map(entry.reqs.map(one => [one[R.key], one]))
    let want = CHUNK
    while (entry.off < stat.size) {
      const buffer = slice(fd, entry.off, Math.min(want, stat.size - entry.off))
      const end = buffer.lastIndexOf(10) + 1
      if (!end) {
        if (entry.off + buffer.length >= stat.size || !buffer.length) break // 末尾半行，留给下次
        want *= 2
        continue
      }
      takeText(entry, index, buffer.toString('utf8', 0, end))
      entry.off += end
      want = CHUNK
    }
    entry.size = stat.size
    entry.mtime = stat.mtimeMs
    entry.head = entry.off ? headOf(fd, entry.off) : ''
    entry.tail = entry.off ? tailOf(fd, entry.off) : ''
    delete entry.gone
    return entry
  } finally { fs.closeSync(fd) }
}

function walk(root, problems) {
  const found = []
  const visit = (dir, rel) => {
    let list
    try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
      if (rel === '' || error.code !== 'ENOENT') problems.unreadable++
      if (rel === '') problems.noRoot = true
      return
    }
    for (const one of list) {
      const next = rel ? `${rel}/${one.name}` : one.name
      if (one.isDirectory()) visit(path.join(dir, one.name), next)
      else if (one.isFile() && rel && one.name.endsWith('.jsonl')) found.push(next)
    }
  }
  visit(root, '')
  return found
}

// ── 缓存：base.json 是全部，delta.json 只放之后变过的文件，避免每次重写全部 ──
const sound = one => one && Array.isArray(one.reqs) && Array.isArray(one.models) && Array.isArray(one.costs) && Number.isInteger(one.off) && typeof one.titles === 'object'
function load(stateDir, root) {
  const baseFile = path.join(stateDir, 'base.json')
  const fine = one => one?.version === VERSION && one.root === root && one.files && typeof one.files === 'object'
  let base = readJson(baseFile)
  let delta = readJson(path.join(stateDir, 'delta.json'))
  // 读到一半别的进程刚好合并了：两边代号对不上，再读一次
  if (fine(base) && fine(delta) && base.gen !== delta.gen) { base = readJson(baseFile); delta = readJson(path.join(stateDir, 'delta.json')) }
  // 旧版本或别的配置目录留下的缓存不算损坏，直接重建
  const foreign = Number.isInteger(base?.version) && (base.version !== VERSION || base.root !== root)
  const broken = !fine(base) && !foreign && fs.existsSync(baseFile)
  const cache = { root, gen: fine(base) ? base.gen : null, files: {}, changed: new Set(), broken }
  const accept = files => { for (const [rel, entry] of Object.entries(files)) if (sound(entry)) cache.files[rel] = entry }
  if (fine(base)) accept(base.files)
  if (fine(base) && fine(delta) && delta.gen === base.gen) {
    accept(delta.files)
    for (const rel of Object.keys(delta.files)) cache.changed.add(rel)
  }
  return cache
}

function save(stateDir, cache) {
  const pack = (gen, files) => JSON.stringify({ version: VERSION, root: cache.root, gen, files })
  if (cache.gen) {
    const text = pack(cache.gen, Object.fromEntries([...cache.changed].map(rel => [rel, cache.files[rel]])))
    let baseSize = 0
    try { baseSize = fs.statSync(path.join(stateDir, 'base.json')).size } catch {}
    if (text.length < Math.max(FOLD, baseSize / 4)) return writeText(path.join(stateDir, 'delta.json'), text)
  }
  sweep(stateDir)
  // 先换 base：此刻中断的话，旧 delta 代号不符会被忽略，不会丢也不会重复
  const gen = `${Date.now().toString(36)}-${process.pid}`
  return writeText(path.join(stateDir, 'base.json'), pack(gen, cache.files)) && writeText(path.join(stateDir, 'delta.json'), pack(gen, {}))
}

function update(cache, problems) {
  const present = walk(cache.root, problems)
  if (problems.noRoot) return false
  let dirty = false
  for (const rel of present) {
    const full = path.join(cache.root, rel)
    const old = cache.files[rel]
    try {
      const stat = fs.statSync(full)
      if (old && !old.gone && old.size === stat.size && old.mtime === stat.mtimeMs) continue
      cache.files[rel] = readFile(full, rel, old, stat)
      cache.changed.add(rel)
      dirty = true
    } catch (error) {
      // 读到一半出错时，entry 可能只更新了一部分：丢掉，下次整份重读
      if (error.code !== 'ENOENT') { problems.unreadable++; delete cache.files[rel]; dirty = true }
    }
  }
  // 记录文件被清理后，已经统计过的数字仍保留，“全部”不会无故变小
  if (!problems.unreadable) {
    const here = new Set(present)
    for (const [rel, entry] of Object.entries(cache.files)) if (!entry.gone && !here.has(rel)) { entry.gone = true; cache.changed.add(rel); dirty = true }
  }
  return dirty
}

// 返回 { files, scannedAt, problems }。shareMs 内别的窗口刚扫过就直接用它的结果；同一时刻只有一个进程在扫。
export function refresh({ configDir, stateDir, shareMs }) {
  const root = path.join(path.resolve(configDir), 'projects')
  const problems = { unreadable: 0, noRoot: false, broken: false, unsaved: false }
  const stampFile = path.join(stateDir, 'scan.json')
  const recent = () => {
    const stamp = readJson(stampFile)
    const age = Date.now() - stamp?.at
    return stamp?.root === root && age >= 0 && age < shareMs ? stamp.at : 0
  }
  const finish = (cache, scannedAt) => { problems.broken = cache.broken; return { files: cache.files, scannedAt, problems } }

  const started = Date.now()
  let release = null
  for (;;) {
    const at = recent()
    if (at) { const cache = load(stateDir, root); if (cache.gen) return finish(cache, at) }
    release = tryLock(path.join(stateDir, 'scan.lock'))
    if (release || Date.now() - started > LOCK_WAIT || !fs.existsSync(stateDir)) break
    sleep(15)
  }
  try {
    const cache = load(stateDir, root)
    const scannedAt = Date.now()
    const dirty = update(cache, problems)
    if (release) {
      if (cache.broken) try { fs.renameSync(path.join(stateDir, 'base.json'), path.join(stateDir, 'base.corrupt.json')) } catch {}
      if ((dirty || !cache.gen) && !problems.noRoot) problems.unsaved = !save(stateDir, cache)
      if (!problems.unsaved && !problems.noRoot) writeText(stampFile, JSON.stringify({ at: scannedAt, root }))
    }
    return finish(cache, scannedAt)
  } finally { release?.() }
}
