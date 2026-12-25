// 原子写入、跨进程锁、文件指纹。
// 锁与原子写入的做法改编自 AGY-Context（meter-storage.js，MIT，见 LICENSE）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const pause = new Int32Array(new SharedArrayBuffer(4))
export const sleep = ms => Atomics.wait(pause, 0, 0, ms)

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// Windows 上目标正被别的进程或杀毒软件打开时会短暂失败，重试几次
function retry(work) {
  for (let turn = 0; ; turn++) {
    try { return work() } catch (error) {
      if (turn >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
      sleep(5 * (turn + 1))
    }
  }
}

// 先写同目录的临时文件再改名替换：别的进程看到的要么是旧的，要么是完整的新的
export function writeText(file, text) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temp, text)
    retry(() => fs.renameSync(temp, file))
    return true
  } catch {
    try { fs.unlinkSync(temp) } catch {}
    return false
  }
}
export const writeJson = (file, data) => writeText(file, JSON.stringify(data))

// 中途被杀的进程会留下临时文件；只清理本模块命名格式的、一分钟以前的
export function sweep(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^\..+\.\d+\.[0-9a-f]{8}\.tmp$/.test(name)) continue
      const file = path.join(dir, name)
      try { if (Date.now() - fs.statSync(file).mtimeMs > 60_000) fs.unlinkSync(file) } catch {}
    }
  } catch {}
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// 拿不到返回 null。持有者已退出、或锁超过 30 秒，视为遗留的锁
export function tryLock(file) {
  const nonce = crypto.randomBytes(6).toString('hex')
  for (let turn = 0; turn < 2; turn++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, nonce }), { flag: 'wx' })
      return () => { try { if (readJson(file)?.nonce === nonce) fs.unlinkSync(file) } catch {} }
    } catch (error) {
      if (error.code === 'ENOENT') { try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch { return null } continue }
      try {
        const age = Math.abs(Date.now() - fs.statSync(file).mtimeMs)
        const owner = readJson(file)
        // 刚建好还没写完内容的锁给 1 秒宽限
        if (owner ? alive(owner.pid) && age < 30_000 : age < 1000) return null
        fs.unlinkSync(file)
      } catch { return null }
    }
  }
  return null
}

export const hash = (data, length = 12) => crypto.createHash('sha1').update(data).digest('base64url').slice(0, length)
