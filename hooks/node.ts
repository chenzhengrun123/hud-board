import type { EngineInterface } from 'claude-code'

// 所有子进程都从这里走：排队，同一时间只跑一个；从插件目录启动，免得运行到项目里的同名程序。
/** 到时限没跑完，或者根本没启动起来 */
export class NoAnswer extends Error {}

let last: Promise<unknown> = Promise.resolve()

export function runNode<T>($: EngineInterface, script: 'gather' | 'changes', input: object, timeoutMs: number): Promise<T> {
  const mine = last.then(async () => {
    const ran = await $.process.run(['node', `${$.plugin.root}/bridge/${script}.mjs`], { cwd: $.plugin.root, stdin: JSON.stringify(input), timeoutMs })
      .catch(error => { throw new NoAnswer(error instanceof Error ? error.message : String(error)) })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.slice(0, 300))
    return JSON.parse(ran.stdout) as T
  })
  last = mine.catch(() => {})
  return mine
}

export function report($: EngineInterface, error: unknown) {
  $.ui.log(`hud-board: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
}
