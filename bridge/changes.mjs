// 给“本轮改动”补上命令改的文件：回合开始记一份 git 起点，之后和现在对比。
// 只用只读的 git 命令，不拿锁、不刷新索引、不联网、不写任何文件；文件内容只换成行指纹交回看板内存。
// 输入 { cwd } 记起点；输入上次的起点则做对比。
import fs from 'node:fs'
import path from 'node:path'

import { compare, fingerprint } from '../hooks/changes.ts'
import { checkTime, disableRepoFilters, git, LIMIT, Slow, status } from './git.mjs'

process.removeAllListeners('warning')
process.on('warning', () => {})

// 单次最多读多少文件、多大、多少行，最多取几个旧版本
const MOST = { size: 512_000, blobs: 10 }
const budget = { reads: 300, lines: 150_000 }
// 符号链接只看它自己，不跟到项目外面去
const stat = file => { checkTime(); try { const s = fs.lstatSync(file); return s.isFile() || s.isSymbolicLink() ? { size: s.size, mtime: s.mtimeMs } : null } catch { return null } }
function lines(file, size) {
  if (size > MOST.size || budget.reads <= 0 || budget.lines <= 0) return null
  budget.reads--
  let found = null
  try { if (fs.lstatSync(file).isFile()) found = fingerprint(fs.readFileSync(file, 'utf8')) } catch {}
  if (found && found.length > budget.lines) return null
  budget.lines -= found?.length ?? 0
  return found
}

async function snapshot(cwd) {
  let top
  try { top = (await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--show-prefix'])).split('\n') } catch (error) {
    // 别的失败（没装 git、目录属主不符）不能说成“不是 git 项目”
    if (/not a git repository|must be run in a work tree/.test(error.message)) return { reason: 'nogit' }
    throw error
  }
  const [real, dir, prefix] = top
  // 从联接目录进来时 git 给的是真实路径；换回会话用的写法，才能和编辑工具给的路径对上
  const shown = `${cwd.replace(/[\\/]+$/, '')}/`.replaceAll(path.sep, '/')
  const root = shown.endsWith(prefix) ? shown.slice(0, shown.length - prefix.length) : real
  if ((stat(path.join(dir, 'index'))?.size ?? 0) > LIMIT.index) throw new Slow()
  await disableRepoFilters(root)
  const { head, files } = await status(root)
  return {
    root, head,
    files: Object.fromEntries([...files.keys()].map(name => {
      const now = stat(path.join(root, name))
      return [name, now && { ...now, lines: lines(path.join(root, name), now.size) }]
    })),
  }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
async function changed({ root, head, files: old }) {
  await disableRepoFilters(root)
  // 两个都有结果再往下走，免得超时退出时留下另一个还在跑
  const both = await Promise.allSettled([
    status(root),
    git(root, ['diff', '--raw', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=all', head ?? EMPTY_TREE, '--']),
  ])
  for (const one of both) if (one.status === 'rejected') throw one.reason
  const [now, raw] = both.map(one => one.value)
  const out = []
  let blobs = MOST.blobs
  // 起点时就有改动的：和当时的内容比，提交、暂存都不影响
  for (const [name, was] of Object.entries(old)) {
    const file = path.join(root, name)
    const is = stat(file)
    if (!was && !is) continue
    if (was && is && was.size === is.size && was.mtime === is.mtime) continue
    if (!is) { out.push({ path: name, kind: 'delete', added: 0, removed: was.lines?.length ?? null, isRough: false }); continue }
    const text = lines(file, is.size)
    const counts = was && !was.lines || !text ? { added: null, removed: null, isRough: false } : compare(was?.lines ?? [], text)
    if (was && counts.added === 0 && counts.removed === 0) continue
    out.push({ path: name, kind: was ? 'edit' : 'new', ...counts })
  }
  // 起点时干净的：git 直接给出从那个提交到现在的差异
  const kinds = new Map()
  const parts = raw.split('\0')
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(':')) { kinds.set(parts[i + 1], parts[i].slice(-1)); i++; continue }
    const m = /^\n?(\d+|-)\t(\d+|-)\t([^]*)$/.exec(parts[i])
    if (!m || Object.hasOwn(old, m[3])) continue
    const [added, removed] = [m[1], m[2]].map(x => (x === '-' ? null : Number(x)))
    const kind = { A: 'new', D: 'delete' }[kinds.get(m[3])] ?? 'edit'
    if (kind === 'delete' && now.files.get(m[3]) === 'new') continue
    if (kind === 'edit' && added === 0 && removed === 0) continue
    out.push({ path: m[3], kind, added, removed, isRough: false })
  }
  for (const [name, kind] of now.files) {
    if (kind !== 'new' || Object.hasOwn(old, name)) continue
    const is = stat(path.join(root, name))
    if (!is) continue
    const text = lines(path.join(root, name), is.size)
    if (!kinds.has(name)) { out.push({ path: name, kind: 'new', added: text?.length ?? null, removed: 0, isRough: false }); continue }
    // 只是不再让 git 管（git rm --cached），文件还在：取当时的内容来比，不算删除
    const was = text && blobs-- > 0 ? fingerprint(await git(root, ['cat-file', 'blob', `${head}:${name}`]).catch(() => '\0')) : null
    const counts = was ? compare(was, text) : { added: null, removed: null, isRough: false }
    if (counts.added !== 0 || counts.removed !== 0) out.push({ path: name, kind: 'edit', ...counts })
  }
  return { changes: out }
}

const input = JSON.parse(fs.readFileSync(0, 'utf8'))
const answer = await (input.root ? changed(input) : snapshot(input.cwd)).catch(error => {
  if (error instanceof Slow) return { reason: 'slow' }
  throw error
})
process.stdout.write(JSON.stringify(answer), () => process.exit())
