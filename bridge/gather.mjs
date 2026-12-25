// 面板的取数进程：统计对话记录，需要时顺带看一眼 git 分支，结果以 JSON 交回面板。不联网。
// 标准输入 { configDir, stateDir, sessionId, cwd?: 给了才看分支 }，标准输出 { ppid, ledger, branch? }
import fs from 'node:fs'
import path from 'node:path'

import { collect } from './data/ledger.mjs'
import { recent } from './data/recent.mjs'
import { calendar, systemZone } from './data/time.mjs'
import { disableRepoFilters, git, LIMIT, Slow, status } from './git.mjs'

/** 分支名和整个仓库还没提交的增减行数 */
async function branchOf(cwd) {
  const [root, dir] = (await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])).split('\n')
  if (fs.statSync(path.join(dir, 'index'), { throwIfNoEntry: false })?.size > LIMIT.index) throw new Slow()
  await disableRepoFilters(root)
  const { head, name, files } = await status(root, 'normal')
  const numbers = head && files.size > 0
    ? await git(root, ['diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', head, '--']) : ''
  const sum = column => numbers.split('\n').reduce((n, line) => n + (Number(line.split('\t')[column]) || 0), 0)
  return { name: name === '(detached)' ? `游离 ${head?.slice(0, 7)}` : name, isDirty: files.size > 0, added: sum(0), removed: sum(1) }
}

const { cwd, ...input } = JSON.parse(fs.readFileSync(0, 'utf8'))
const output = { ppid: process.ppid }
if (cwd) output.branch = await branchOf(cwd).catch(error => (error instanceof Slow ? 'slow' : null))
const ledger = await collect(input)
// 界面自己算不出电脑时区：会话里的 TZ 可能被设成了别处
if (ledger.offsetMinutes === undefined) {
  const { midnight, today } = calendar(systemZone(input.stateDir))
  const { year, month, day } = today(ledger.at)
  ledger.offsetMinutes = (Date.UTC(year, month - 1, day) - midnight(year, month, day)) / 60_000
}
// 找不回来就只显示这个窗口里亲眼看到的，不影响统计
try { ledger.recent = recent(input) } catch {}
output.ledger = ledger
process.stdout.write(JSON.stringify(output))
