import type { EngineInterface } from 'claude-code'

import type { Live, Period, Reading, Spent, Tab } from '../types'
import { report } from './node'
import { extend } from './readings'

// 各窗口共用的目录：每个窗口写自己的心跳（格式同 bridge/data/live.mjs），看别的窗口的；另存一份页签偏好。
// 都用引擎自带的文件读写，不启动进程；先写临时文件再改名，别的窗口不会读到半截。
export type Place = { configDir: string; stateDir: string }

/** 正式目录是 <配置目录>\plugins\hud-board\v2；测试时用环境变量 HUD_BOARD_STATE 指到别处 */
export async function placeOf($: EngineInterface): Promise<Place | null> {
  // 没设 CLAUDE_CONFIG_DIR 时，从对话记录的位置往上推，不去猜用户目录
  const configDir = (await $.env.get('CLAUDE_CONFIG_DIR'))?.trim() || /^(.+)[\\/]projects[\\/][^\\/]+[\\/][^\\/]+$/.exec((await $.session.info()).transcriptPath)?.[1]
  if (!configDir) return null
  return { configDir, stateDir: (await $.env.get('HUD_BOARD_STATE'))?.trim() || `${configDir}/plugins/hud-board/v2` }
}

async function writeWhole($: EngineInterface, dir: string, name: string, data: unknown) {
  // 临时文件名里带进程号，两个窗口不会写同一个
  const temp = `${dir}/.${name}.${pid ?? 0}.00000000.tmp`
  await $.fs.write(temp, JSON.stringify(data))
  await $.fs.rename(temp, `${dir}/${name}`)
}

// —— 心跳 ——
let pid: number | null = null
let isReady = false
let guesses: number[] = []
/** 取数进程的父进程就是本窗口。连续两次相同才采信，免得把中间的外壳程序当成窗口；三次都对不上就不写进程号，只靠心跳过期判断 */
export function notePid(ppid: number) {
  if (isReady) return
  guesses = [...guesses, ppid]
  if (guesses.length > 1 && guesses.at(-2) === ppid) pid = ppid
  isReady = pid !== null || guesses.length >= 3
}
export const isPidKnown = () => isReady

type Beat = Pick<Live, 'title' | 'model' | 'state' | 'limits'> & Pick<Reading, 'usd' | 'startedAt'> &
  { id: string; at: number; pid: number | null; cwd: string; context: { tokens: number; limit: number } | null; agentsRunning: number; readings: Spent[] }
let sent: Beat | null = null
const nameOf = (b: Pick<Beat, 'id' | 'pid'>) => `${b.id}.${b.pid ?? 0}.json`
const faceOf = (b: Beat) => JSON.stringify([b.id, b.title, b.model, b.state, b.agentsRunning, b.limits.map(l => l.percent), b.context && Math.round((b.context.tokens / b.context.limit) * 100)])

// 写入排队，免得旧的一次盖住新的
let writing: Promise<void> = Promise.resolve()
function queue($: EngineInterface, work: () => Promise<void>) {
  return (writing = writing.then(work).catch(error => report($, error)))
}

const EVERY = 14_000
/** 有变化就写，没变化每 14 秒写一次；at 是读到 usd 的时刻，不是写心跳的时刻 */
export function beat($: EngineInterface, place: Place, id: string, live: Live & Pick<Reading, 'usd'>, at: number, agentsRunning: number) {
  return queue($, async () => {
    if (!isReady) return
    const { context, title, model, state, limits, usd, startedAt } = live
    const dir = `${place.stateDir}/beats`
    const next: Beat = { id, pid, at, cwd: await $.session.cwd(), title, model, state, context: context && { tokens: context.tokens, limit: context.limit }, agentsRunning, limits, usd, startedAt, readings: [] }
    if (sent?.id === id && faceOf(sent) === faceOf(next) && at - sent.at < EVERY - 1000) return
    // 面板重载后内存里没有了，从自己的心跳文件接着记
    const old = sent?.id === id ? sent : await $.fs.read(`${dir}/${nameOf(next)}`).then(text => JSON.parse(text) as Beat).catch(() => null)
    next.readings = extend(old?.readings ?? [], usd, at, startedAt)
    await writeWhole($, dir, nameOf(next), next)
    sent = next
  })
}

/** 窗口关了或换了对话：标成已关闭，不删文件，里面的额度读数和花费还用得上 */
export function leave($: EngineInterface, place: Place, id: string) {
  return queue($, async () => {
    if (sent?.id !== id) return
    await writeWhole($, `${place.stateDir}/beats`, nameOf(sent), { ...sent, closed: true })
    sent = null
  })
}

// —— 看别的窗口有没有变化。有变化才值得启动取数进程 ——
const seen = new Map<string, { mtime: number; face: string }>()
export async function othersChanged($: EngineInterface, place: Place): Promise<boolean> {
  const now = await $.clock.now()
  const dir = `${place.stateDir}/beats`
  let isChanged = false
  for (const f of await $.fs.list(dir).catch(() => [])) {
    if (f.name.startsWith('.') || !f.name.endsWith('.json') || (sent && f.name === nameOf(sent))) continue
    const old = seen.get(f.name)
    if (old ? old.mtime === f.mtimeMs : now - f.mtimeMs > 60_000) continue
    const one = await $.fs.read(`${dir}/${f.name}`).then(text => JSON.parse(text) as Beat & { closed?: boolean }).catch(() => null)
    if (!one) continue
    const face = JSON.stringify([one.closed, faceOf(one)])
    if (face !== old?.face) isChanged = true
    seen.set(f.name, { mtime: f.mtimeMs, face })
  }
  return isChanged
}

// —— 页签偏好：新开的窗口沿用最近一次的选择 ——
export type Taste = { tab: Tab; period: Period }
export async function loadTaste($: EngineInterface, place: Place): Promise<Partial<Taste>> {
  return $.fs.read(`${place.stateDir}/view.json`).then(text => JSON.parse(text) as Partial<Taste>).catch(() => ({}))
}
export async function saveTaste($: EngineInterface, place: Place, { tab, period }: Taste) {
  await writeWhole($, place.stateDir, 'view.json', { tab, period }).catch(error => report($, error))
}
