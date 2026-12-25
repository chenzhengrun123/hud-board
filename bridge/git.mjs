// 只读 git 调用的统一防护：不拿锁、不刷新索引、不联网、不触发仓库自带的程序（filter、fsmonitor、外部 diff、同名 git.exe）。
import { execFile } from 'node:child_process'

export const LIMIT = { ms: 3000, total: 8000, index: 20_000_000, paths: 5000 }
const end = Date.now() + LIMIT.total
export class Slow extends Error {}
export const checkTime = () => { if (Date.now() > end) throw new Slow() }

// Windows 会先在当前目录找 git.exe，所以换到插件自己的目录，免得运行仓库里的同名程序
process.chdir(import.meta.dirname)
// 不联网补取缺少的对象；报错固定用英文，方便辨认
const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' }

export const git = (dir, args) => new Promise((done, fail) => {
  let isLate = false
  const child = execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, ...args], { env, maxBuffer: 8_000_000, windowsHide: true }, (error, out) => {
    clearTimeout(timer)
    if (isLate) return
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail(new Slow())
    else if (error) fail(error)
    else done(out)
  })
  // Windows 上 git.exe 只是外壳，要连它启动的子进程一起停；停完就返回，不等输出管道关闭
  const timer = setTimeout(() => {
    isLate = true
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => fail(new Slow()))
    else { child.kill(); fail(new Slow()) }
  }, Math.max(1, Math.min(LIMIT.ms, end - Date.now())))
})

/** git 比对内容时会运行 filter 配置里的程序。仓库自己带的一律停用，用户全局装的（如 LFS）照常。 */
export async function disableRepoFilters(dir) {
  const parts = (await git(dir, ['config', '--show-scope', '--includes', '-z', '--name-only', '--get-regexp', '^filter\\.']).catch(error => {
    if (error.code === 1) return ''
    throw error
  })).split('\0')
  const names = new Set()
  for (let i = 0; i + 1 < parts.length; i += 2)
    if (parts[i] === 'local' || parts[i] === 'worktree') names.add(parts[i + 1].slice(0, parts[i + 1].lastIndexOf('.')))
  // 走环境变量而不是 -c：名字里可以有等号
  let n = Number(env.GIT_CONFIG_COUNT) || 0
  for (const name of names)
    for (const [key, value] of [['clean', ''], ['process', ''], ['required', 'false']]) {
      env[`GIT_CONFIG_KEY_${n}`] = `${name}.${key}`
      env[`GIT_CONFIG_VALUE_${n++}`] = value
    }
  env.GIT_CONFIG_COUNT = String(n)
}

/** 有改动的文件（不含子模块和嵌套仓库）、当前提交与分支名 */
export async function status(root, untracked = 'all') {
  const parts = (await git(root, ['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${untracked}`, '--ignore-submodules=all'])).split('\0')
  let head = null
  let name = ''
  const files = new Map()
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]
    if (line.startsWith('# branch.oid ')) head = line.slice(13) === '(initial)' ? null : line.slice(13)
    else if (line.startsWith('# branch.head ')) name = line.slice(14)
    else if (line.startsWith('? ')) { if (untracked !== 'all' || !line.endsWith('/')) files.set(line.slice(2), 'new') }
    else if (/^[12u] /.test(line)) {
      files.set(line.split(' ').slice({ 1: 8, 2: 9, u: 10 }[line[0]]).join(' '), 'tracked')
      if (line[0] === '2') files.set(parts[++i], 'tracked')
    }
  }
  if (files.size > LIMIT.paths) throw new Slow()
  return { head, name, files }
}
