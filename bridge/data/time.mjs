// 按指定时区算日界线，不依赖进程自己的 TZ。
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { readJson, writeJson } from './store.mjs'

const DAY = 86_400_000
const ZONE_KEPT = 10 * 60_000

export function validZone(zone) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true } catch { return false }
}

// 电脑本机时区。会话把 TZ 设成别的时区时，Node 启动后再删 TZ 不起作用（实测），
// 所以另起一个不带 TZ 的 node 问一次（约 60 毫秒），结果记 10 分钟。
export function systemZone(stateDir) {
  const own = () => Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!process.env.TZ) return own()
  const file = path.join(stateDir, 'timezone.json')
  const kept = readJson(file)
  const age = Date.now() - kept?.at
  if (age >= 0 && age < ZONE_KEPT && validZone(kept.zone)) return kept.zone
  const { TZ, ...env } = process.env
  const asked = spawnSync(process.execPath, ['-p', 'Intl.DateTimeFormat().resolvedOptions().timeZone'], { env, encoding: 'utf8', windowsHide: true, timeout: 5000 })
  const zone = asked.stdout?.trim()
  if (!zone || !validZone(zone)) return validZone(kept?.zone) ? kept.zone : own()
  writeJson(file, { at: Date.now(), zone })
  return zone
}

export function calendar(zone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  })
  const wall = at => {
    const p = {}
    for (const { type, value } of format.formatToParts(at)) p[type] = Number(value)
    return p
  }
  const offset = at => {
    const p = wall(at)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000
  }
  // 某天 0 点对应的时刻；天数可以越界（如 0 日、32 日），由 Date.UTC 折算
  const midnight = (year, month, day) => {
    const local = Date.UTC(year, month - 1, day)
    const first = local - offset(local)
    return local - offset(first)
  }
  return {
    midnight,
    today: at => { const { year, month, day } = wall(at); return { year, month, day } },
    hour: at => wall(at).hour,
    // 周一为 0
    weekday: ({ year, month, day }) => (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7,
    label: ({ year, month, day }, shift = 0) => new Date(Date.UTC(year, month - 1, day) + shift * DAY).toISOString().slice(0, 10),
  }
}
