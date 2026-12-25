// 心跳：每个窗口一个文件 beats\<会话>.<进程号>.json，同一会话开两个窗口也互不覆盖。
import fs from 'node:fs'
import path from 'node:path'
import { alive, hash, readJson, tryLock, writeJson } from './store.mjs'

export const BEAT_TTL = 60_000
const KEEP = 8 * 86_400_000
const READINGS = 12
const STATES = ['working', 'waiting', 'idle']

const folder = stateDir => path.join(stateDir, 'beats')
const safe = id => /^[\w-]{1,80}$/.test(id) ? id : hash(String(id), 27)
const fileOf = (stateDir, id, pid) => path.join(folder(stateDir), `${safe(id)}.${Number.isInteger(pid) ? pid : 0}.json`)

const text = (value, most) => typeof value === 'string' ? [...value].slice(0, most).join('') : ''
const number = value => Number.isFinite(value) ? value : null
const usdOf = value => Number.isFinite(value) && value >= 0 ? value : null
const soundReadings = list => (Array.isArray(list) ? list : []).filter(r => r && usdOf(r.usd) !== null && number(r.at) !== null)

// 只留约定里的字段，防止正文混进来
function clean(one) {
  const context = one.context && number(one.context.tokens) !== null && one.context.limit > 0 ? { tokens: one.context.tokens, limit: one.context.limit } : null
  return {
    id: String(one.id), pid: Number.isInteger(one.pid) ? one.pid : null, at: number(one.at) ?? Date.now(),
    cwd: text(one.cwd, 400), title: text(one.title, 60), model: text(one.model, 80),
    state: STATES.includes(one.state) ? one.state : 'idle', context, agentsRunning: Math.max(0, Math.trunc(number(one.agentsRunning) ?? 0)),
    usd: usdOf(one.usd), startedAt: one.startedAt > 0 ? number(one.startedAt) : null,
    limits: (Array.isArray(one.limits) ? one.limits : []).filter(l => l && typeof l.kind === 'string' && number(l.percent) !== null && number(l.seenAt) !== null)
      .map(l => ({ kind: text(l.kind, 40), percent: l.percent, resetsAt: number(l.resetsAt), seenAt: l.seenAt })),
  }
}

export async function beat(stateDir, one) {
  if (!one?.id) throw new Error('心跳缺少会话编号')
  const file = fileOf(stateDir, one.id, one.pid)
  const next = clean(one)
  return writeJson(file, { ...next, readings: extend(readJson(file), next) })
}

// 自报花费留最近几次读数，好挑一个能和明细对上时刻的。累计起点变了或数变小了，说明计数器换过，旧读数作废
function extend(old, next) {
  const list = soundReadings(old?.readings)
  if (next.usd === null) return list
  const last = list.at(-1)
  const kept = last && (last.start !== next.startedAt || last.usd > next.usd + 1e-9 || last.at > next.at) ? [] : list
  if (kept.at(-1)?.usd === next.usd) kept.pop()
  return [...kept, { usd: next.usd, at: next.at, start: next.startedAt }].slice(-READINGS)
}

// 心跳文件过期清理前，把自报花费并进 usd.json，窗口关掉多久都还能算差额
function retire(stateDir, files) {
  const release = tryLock(path.join(stateDir, 'usd.lock'))
  if (!release) return
  try {
    const target = path.join(stateDir, 'usd.json')
    const all = readJson(target) ?? {}
    for (const { one, readings } of files) {
      const mine = readings.at(-1)
      if (mine && !(all[one.id]?.at(-1)?.at >= mine.at)) all[one.id] = readings
    }
    if (writeJson(target, all)) for (const { file } of files) try { fs.unlinkSync(file) } catch {}
  } finally { release() }
}

// 给了 pid 只撤那一个窗口；没给就撤掉这个会话的全部窗口，还开着的窗口下次心跳会自己补上。
// 额度读数和自报花费在窗口关了以后还有用，所以只标记关闭，不删文件
export async function leave(stateDir, id, pid) {
  let names = []
  try { names = fs.readdirSync(folder(stateDir)) } catch { return }
  for (const name of names) {
    if (!name.startsWith(`${safe(id)}.`) || !name.endsWith('.json')) continue
    const file = path.join(folder(stateDir), name)
    const one = readJson(file)
    if (one && (pid === undefined || pid === null || one.pid === pid)) writeJson(file, { ...one, closed: true })
  }
}

export function readBeats(stateDir, now) {
  const sessions = new Map()
  const limits = new Map()
  const reported = new Map(Object.entries(readJson(path.join(stateDir, 'usd.json')) ?? {}).map(([id, list]) => [id, { readings: soundReadings(list), live: 0 }]))
  const old = []
  // 时间在“将来”的读数是时钟回拨前留下的，排到最后
  const rank = list => { const at = list.at(-1)?.at ?? -1; return at > now + 60_000 ? 0 : at }
  let names = []
  try { names = fs.readdirSync(folder(stateDir)) } catch {}
  for (const name of names) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue
    const file = path.join(folder(stateDir), name)
    const raw = readJson(file)
    if (!raw?.id) continue
    const one = clean(raw)
    const readings = soundReadings(raw.readings)
    const held = reported.get(one.id) ?? { readings: [], live: 0 }
    if (readings.length) {
      if (!(rank(held.readings) >= rank(readings))) held.readings = readings
      reported.set(one.id, held)
    }
    // 时钟被往回拨后，旧读数的时间会在“将来”，不能让它一直压着新读数
    for (const limit of one.limits) {
      const seenAt = limit.seenAt > now + 60_000 ? 0 : limit.seenAt
      const kept = limits.get(limit.kind)
      if (!kept || seenAt > kept.rank) limits.set(limit.kind, { rank: seenAt, limit })
    }
    const age = now - one.at
    const running = one.pid === null || alive(one.pid)
    // 时间在将来：进程还在就信它（下次心跳会改正），查不到进程就只容忍一个有效期
    const fresh = age < BEAT_TTL && (age > -BEAT_TTL || one.pid !== null)
    if (raw.closed || !running || !fresh) {
      if (Math.abs(age) > KEEP) old.push({ file, one, readings })
      continue
    }
    if (readings.length) held.live++
    const other = sessions.get(one.id)
    if (!other) { sessions.set(one.id, one); continue }
    // 同一会话两个窗口：状态取最忙的，其余取最近的一次
    const [late, early] = one.at >= other.at ? [one, other] : [other, one]
    sessions.set(one.id, {
      ...late, context: late.context ?? early.context,
      state: STATES[Math.min(STATES.indexOf(late.state), STATES.indexOf(early.state))],
      agentsRunning: Math.max(late.agentsRunning, early.agentsRunning),
    })
  }
  if (old.length) retire(stateDir, old)
  // reported：每个会话最近的自报花费；live 是同时开着、各自在累计的窗口数
  return { sessions, reported, limits: [...limits.values()].map(one => one.limit) }
}
