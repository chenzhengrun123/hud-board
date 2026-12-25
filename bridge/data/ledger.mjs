// 统计引擎入口：collect / beat / leave。口径见 ../CONTRACT.md，规则说明见各函数注释。
import path from 'node:path'
import { beat, leave, readBeats } from './live.mjs'
import { PRICE_SOURCE, priceOf } from './prices.mjs'
import { BATCH, FAST, NO_SPLIT, R, refresh, SIDE, US } from './scan.mjs'
import { calendar, systemZone, validZone } from './time.mjs'

export { beat, leave }

const HOUR = 3_600_000
const SESSIONS = 20
const LIMITS = {
  five_hour: { length: 5 * HOUR, slot: 'fiveHour' },
  seven_day: { length: 7 * 24 * HOUR, slot: 'sevenDay' },
}
// 测速至少要有这么多样本，否则给 null
const SPEED = { eachOutput: 100, requests: 3, output: 1000 }

// ── 累加器 ──
const tally = () => ({ input: 0, output: 0, read: 0, write: 0, requests: 0, usd: 0, priced: 0, unpriced: new Set() })
function add(sum, one) {
  sum.input += one.input
  sum.output += one.output
  sum.read += one.read
  sum.write += one.write
  sum.requests++
  if (one.usd === null) sum.unpriced.add(one.model)
  else { sum.usd += one.usd; sum.priced++ }
}
// 全部请求都查不到单价时 usd 为 null；只有一部分查不到时，usd 是查得到的那部分，unpriced 列出缺的模型
const usage = sum => ({
  input: sum.input, output: sum.output, read: sum.read, write: sum.write, requests: sum.requests,
  usd: sum.requests && !sum.priced ? null : sum.usd, unpriced: [...sum.unpriced].sort(),
})
const tokens = sum => sum.input + sum.output + sum.read + sum.write

function byModel() {
  const models = new Map()
  return {
    add(one) {
      let sum = models.get(one.model)
      if (!sum) models.set(one.model, sum = { ...tally(), fast: { requests: 0, output: 0, ms: 0 } })
      add(sum, one)
      if (one.genMs > 0 && one.output >= SPEED.eachOutput) { sum.fast.requests++; sum.fast.output += one.output; sum.fast.ms += one.genMs }
    },
    list: () => [...models].sort((a, b) => tokens(b[1]) - tokens(a[1])).map(([model, sum]) => ({
      model, ...usage(sum),
      tps: sum.fast.requests >= SPEED.requests && sum.fast.output >= SPEED.output ? sum.fast.output / sum.fast.ms * 1000 : null,
    })),
  }
}

// ── 把缓存里的一行展开成一次请求 ──
function unpack(entry, row) {
  const flags = row[R.flags]
  const model = entry.models[row[R.model]]
  const one = {
    key: row[R.key], at: row[R.at], end: row[R.end], model, input: row[R.input], output: row[R.output], read: row[R.read],
    write: row[R.write5m] + row[R.write1h], genMs: row[R.genMs], agent: entry.agent || Boolean(flags & SIDE), usd: null,
  }
  one.usd = priceOf(model, {
    input: one.input, output: one.output, read: one.read, write5m: row[R.write5m], write1h: row[R.write1h], searches: row[R.searches],
    fast: Boolean(flags & FAST), us: Boolean(flags & US), batch: Boolean(flags & BATCH),
  })
  return one
}

// 去重：同一次请求（message.id + requestId）在给定的一组文件里只留一份，取输出最大的；主对话优先于子代理
function distinct(entries) {
  const best = new Map()
  for (const entry of entries) {
    for (const row of entry.reqs) {
      const kept = best.get(row[R.key])
      if (!kept || row[R.output] > kept.row[R.output]) best.set(row[R.key], { entry: kept && !kept.entry.agent ? kept.entry : entry, from: entry, row })
    }
  }
  return [...best.values()].map(({ entry, from, row }) => {
    const one = unpack(from, row)
    if (entry !== from) one.agent = false
    return one
  })
}

const titleOf = entry => entry && (entry.titles.custom || entry.titles.name || entry.titles.ai || entry.titles.summary || entry.titles.first) || ''
const mainFirst = (a, b) => a.agent - b.agent || a.first - b.first

// 自报的累计花费 − 同一时刻为止的明细。只用能对准时刻的读数，对不准返回 null，不猜。
//  · 只比累计起点（start）之后的明细：分支出来的对话和没有旧值可接的恢复，都从 0 重新累计，不含复制来的旧记录
//  · 心跳读数的前后 1 秒内、cost-state 前后两行之间若正好有请求完成，说不清算没算进去，换更早的读数
function gapOf(group, requests, held, scannedAt) {
  const readings = held?.live > 1 ? [] : [...(held?.readings ?? [])].reverse()
    .filter(one => one.at <= scannedAt - 1000) // 刚完成的请求可能还没写进记录
    .map(one => ({ usd: one.usd, start: one.start, until: one.at, from: one.at - 1000, to: one.at + 1000 }))
  const costs = held?.live > 1 ? [] : [...(group.main?.costs ?? [])].reverse()
    .map(one => ({ usd: one.usd, start: one.start, until: one.lo, from: one.lo, to: one.hi || Infinity }))
  for (const one of [...readings, ...costs]) {
    if (requests.some(r => r.end > one.from && r.end < one.to)) continue
    // 不知道从何时开始累计，又有和别的对话相同的旧记录：分不清包不包含旧部分
    if (one.start === null && group.isShared) continue
    const logged = requests.filter(r => r.end <= one.until && r.at >= (one.start ?? 0) - 1000)
    if (logged.some(r => r.usd === null)) continue
    const gap = one.usd - logged.reduce((sum, r) => sum + r.usd, 0)
    return { gap: gap < 0.01 ? 0 : gap, usd: one.usd, start: one.start }
  }
  return null
}

// 同一次请求出现在几个对话里时，开始得最早的那个是原对话，其余的是分支（isFork）；isShared 两边都标
function markForks(groups) {
  const first = group => group.main ?? group.entries[0]
  const order = [...groups.values()].sort((a, b) => first(a).begun - first(b).begun || first(a).born - first(b).born || (a.id < b.id ? -1 : 1))
  const owners = new Map()
  for (const group of order) {
    for (const entry of group.entries) {
      for (const row of entry.reqs) {
        const owner = owners.get(row[R.key])
        if (!owner) owners.set(row[R.key], group)
        else if (owner !== group) group.isFork = group.isShared = owner.isShared = true
      }
    }
  }
}

export async function collect({ configDir, stateDir, sessionId = null, now = Date.now(), timeZone, shareMs = 1500 }) {
  if (!configDir || !stateDir) throw new Error('缺少 configDir 或 stateDir')
  const warnings = []
  if (timeZone && !validZone(timeZone)) { warnings.push(`时区 ${timeZone} 无效，已改用电脑时区`); timeZone = null }
  const clock = calendar(timeZone || systemZone(stateDir))
  const { files, scannedAt, problems } = refresh({ configDir, stateDir, shareMs })
  const beats = readBeats(stateDir, now)

  // ── 按会话归拢 ──
  const groups = new Map()
  for (const entry of Object.values(files)) {
    if (!entry.session) continue
    const group = groups.get(entry.session) ?? { id: entry.session, entries: [], main: null, last: 0, gone: true }
    groups.set(entry.session, group)
    group.entries.push(entry)
    group.last = Math.max(group.last, entry.last)
    if (!entry.gone) group.gone = false
    if (!entry.agent && (!group.main || (group.main.gone ?? false) > (entry.gone ?? false) || entry.last > group.main.last)) group.main = entry
  }
  for (const group of groups.values()) group.entries.sort(mainFirst)
  markForks(groups)

  // ── 时间界线 ──
  const day = clock.today(now)
  const start = shift => clock.midnight(day.year, day.month, day.day + shift)
  const bounds = Array.from({ length: 31 }, (_, i) => start(i - 29)) // 最近 30 天每天 0 点，外加明天 0 点
  const [today, tomorrow] = [bounds[29], bounds[30]]
  const yesterday = bounds[28]
  const week = start(-clock.weekday(day))
  const month = clock.midnight(day.year, day.month, 1)

  // ── 额度 ──
  const limits = []
  const windows = { fiveHour: null, sevenDay: null }
  const windowStart = { fiveHour: null, sevenDay: null }
  for (const limit of beats.limits) {
    const known = LIMITS[limit.kind]
    // 重置时刻已过，这个百分比属于上一个窗口；有更新的读数时 readBeats 已经选了新的
    if (limit.resetsAt !== null && limit.resetsAt <= now) { limits.push({ ...limit, expired: true }); continue }
    limits.push(limit)
    if (known && limit.resetsAt !== null) windowStart[known.slot] = limit.resetsAt - known.length
  }

  // ── 全局：每次请求只算一次 ──
  const sums = { today: tally(), yesterday: tally(), week: tally(), month: tally(), all: tally(), fiveHour: tally(), sevenDay: tally() }
  const models = { today: byModel(), week: byModel(), month: byModel() }
  const days = bounds.slice(0, 30).map(() => tally())
  const hours = Array(24).fill(0)
  const hourOf = new Map()
  let since = null
  let noSplit = 0
  for (const one of distinct(Object.values(files).sort(mainFirst))) {
    const { at } = one
    if (since === null || at < since) since = at
    add(sums.all, one)
    for (const slot of ['fiveHour', 'sevenDay']) if (windowStart[slot] !== null && at >= windowStart[slot] && at <= now) add(sums[slot], one)
    if (at >= tomorrow) continue // 时钟错乱留下的将来记录，只进“全部”
    if (at >= month) { add(sums.month, one); models.month.add(one) }
    if (at >= week) { add(sums.week, one); models.week.add(one) }
    if (at >= bounds[0]) {
      let slot = 29
      while (at < bounds[slot]) slot--
      add(days[slot], one)
    }
    if (at >= yesterday && at < today) add(sums.yesterday, one)
    if (at >= today) {
      add(sums.today, one)
      models.today.add(one)
      const quarter = Math.floor(at / 900_000)
      if (!hourOf.has(quarter)) hourOf.set(quarter, clock.hour(at))
      hours[hourOf.get(quarter)] += tokens(one)
    }
  }
  for (const slot of ['fiveHour', 'sevenDay']) if (windowStart[slot] !== null) windows[slot] = usage(sums[slot])
  for (const entry of Object.values(files)) for (const row of entry.reqs) if (row[R.flags] & NO_SPLIT) noSplit++

  // ── 各对话：按自己的文件算，复制来的旧记录也算它的内容 ──
  const details = new Map()
  const detail = group => {
    if (!details.has(group.id)) details.set(group.id, distinct(group.entries))
    return details.get(group.id)
  }
  const rows = []
  const shown = new Set()
  let rowsOverlap = false
  const listed = [...groups.values()].filter(group => beats.sessions.has(group.id) || (!group.gone && group.main && group.entries.some(one => one.reqs.length)))
  for (const [id, one] of beats.sessions) if (!groups.has(id)) listed.push({ id, entries: [], main: null, last: one.at })
  const front = group => group.id === sessionId ? 2 : beats.sessions.has(group.id) ? 1 : 0
  // 名额不够时先保住本对话和开着的窗口，再按时间补
  const chosen = listed.sort((a, b) => front(b) - front(a) || b.last - a.last).slice(0, SESSIONS).sort((a, b) => b.last - a.last)
  for (const group of chosen) {
    const live = beats.sessions.get(group.id)
    const total = tally()
    const daily = tally()
    for (const one of detail(group)) {
      add(total, one)
      if (one.at < today || one.at >= tomorrow) continue
      add(daily, one)
      if (shown.has(one.key)) rowsOverlap = true
      shown.add(one.key)
    }
    const cwd = group.main?.cwd || live?.cwd || ''
    rows.push({
      id: group.id, title: titleOf(group.main) || live?.title || '（无标题）', project: path.win32.basename(cwd), cwd,
      model: live?.model || group.main?.model || '', state: live?.state ?? 'closed', lastAt: group.last || live?.at || 0, isSelf: group.id === sessionId, ...(group.isFork ? { isFork: true } : {}),
      context: live?.context ?? null, agentsRunning: live?.agentsRunning ?? 0, today: usage(daily), total: usage(total),
    })
  }

  // ── 本对话 ──
  let self = null
  const own = groups.get(sessionId)
  if (own) {
    const sum = { main: tally(), agents: tally(), total: tally(), turn: tally() }
    const used = byModel()
    const turnStartedAt = own.main?.turn || null
    for (const one of detail(own)) {
      add(sum.total, one)
      add(one.agent ? sum.agents : sum.main, one)
      if (turnStartedAt !== null && one.at >= turnStartedAt) add(sum.turn, one)
      used.add(one)
    }
    self = {
      main: usage(sum.main), agents: usage(sum.agents), total: usage(sum.total), turn: usage(sum.turn), turnStartedAt,
      models: used.list(), compactions: own.main?.compactions ?? 0,
    }
  }
  const said = beats.reported.get(sessionId)?.readings.at(-1)
  const selfUsd = said ? { value: said.usd, source: 'reported', at: said.at }
    : { value: self?.total.usd ?? null, source: 'log', at: self?.total.requests ? own.last : null }

  // ── 自报花费比明细多出的部分 ──
  const gaps = new Map()
  const starts = new Map()
  let skipped = 0
  for (const group of groups.values()) {
    const requests = detail(group)
    if (!requests.length && !beats.reported.has(group.id)) continue
    const found = gapOf(group, requests, beats.reported.get(group.id), scannedAt)
    if (!found) { skipped++; continue }
    // 两个对话的累计起点相同，说明是同一个计数器带过来的，只留累计较多的，避免重复相加
    const twin = found.start ? starts.get(found.start) : null
    if (twin && twin.usd >= found.usd) { skipped++; continue }
    if (twin) { gaps.delete(twin.id); skipped++ }
    if (found.start) starts.set(found.start, { id: group.id, usd: found.usd })
    gaps.set(group.id, found.gap)
  }
  const unlogged = {
    self: gaps.get(sessionId) ?? null, all: gaps.size ? [...gaps.values()].reduce((a, b) => a + b, 0) : null, counted: gaps.size, skipped,
  }

  // ── 提示 ──
  if (problems.noRoot) warnings.push('找不到对话记录目录')
  else if (problems.unreadable) warnings.push(`有 ${problems.unreadable} 个记录文件暂时读不了，数字可能偏小`)
  if (problems.broken) warnings.push('统计缓存损坏，已重新统计')
  if (problems.unsaved) warnings.push('统计缓存写不进去，每次都要重读')
  const bad = Object.values(files).reduce((all, one) => all + one.bad, 0)
  if (bad) warnings.push(`有 ${bad} 行记录损坏，已跳过`)
  if (sums.all.unpriced.size) warnings.push(`查不到单价，花费未计入：${[...sums.all.unpriced].sort().join('、')}`)
  if (noSplit) warnings.push(`有 ${noSplit} 次请求没写明缓存时长，按 5 分钟价折算`)
  if (now - Date.parse(PRICE_SOURCE.checkedOn) > 120 * 24 * HOUR) warnings.push(`单价是 ${PRICE_SOURCE.checkedOn} 查的，可能已变`)

  return {
    at: now, since, limits, windows,
    today: usage(sums.today), yesterday: usage(sums.yesterday), week: usage(sums.week), month: usage(sums.month), all: usage(sums.all),
    self, selfUsd, unlogged, sessions: rows, rowsOverlap,
    models: { today: models.today.list(), week: models.week.list(), month: models.month.list() },
    hours, days: days.map((sum, i) => ({ date: clock.label(day, i - 29), tokens: tokens(sum), usd: usage(sum).usd })),
    warnings,
  }
}
