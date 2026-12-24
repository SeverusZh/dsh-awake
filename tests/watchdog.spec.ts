/**
 * 看门狗脚本行为测试（Linux）：验证 `node -e WATCHDOG_SCRIPT payload` 在
 * stdin EOF / SIGTERM 时能终止子进程（原 tests/watchdog.mjs 移植到 vitest）。
 * 非 Linux 平台跳过（通过 pgrep -P 只跟踪本测试拉起的看门狗子进程）。
 */
import { execSync, spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { WATCHDOG_SCRIPT } from '../src/modes/shared/tools.js'

const isLinux = process.platform === 'linux'
const runOnLinux = isLinux ? describe : describe.skip

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function childSleepPids(parentPid: number): number[] {
  try {
    const out = execSync(`pgrep -P ${parentPid} -x sleep`, { encoding: 'utf8' }).trim()
    return out.length > 0 ? out.split('\n').map(Number) : []
  } catch {
    return []
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForChild(parentPid: number, timeoutMs = 2000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const children = childSleepPids(parentPid)
    if (children.length > 0) return children
    await sleep(100)
  }
  return childSleepPids(parentPid)
}

async function waitGone(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!alive(pid)) return true
    await sleep(100)
  }
  return !alive(pid)
}

runOnLinux('看门狗脚本（Linux）', () => {
  it('场景1：stdin EOF（模拟 dsh 崩溃）→ 子进程被终止', async () => {
    const watchdog = spawn(process.execPath, ['-e', WATCHDOG_SCRIPT, JSON.stringify(['sleep', '300'])], {
      stdio: ['pipe', 'ignore', 'inherit'],
    })
    const children = await waitForChild(watchdog.pid!)
    expect(children).toHaveLength(1)
    const childPid = children[0]!
    expect(alive(childPid)).toBe(true)
    watchdog.stdin?.end()
    await sleep(1000)
    expect(watchdog.exitCode !== null || watchdog.signalCode !== null).toBe(true)
    expect(await waitGone(childPid)).toBe(true)
  }, 20000)

  it('场景2：SIGTERM（模拟 dsh 正常释放）→ 子进程被终止', async () => {
    const watchdog = spawn(process.execPath, ['-e', WATCHDOG_SCRIPT, JSON.stringify(['sleep', '300'])], {
      stdio: ['pipe', 'ignore', 'inherit'],
    })
    const children = await waitForChild(watchdog.pid!)
    expect(children).toHaveLength(1)
    const childPid = children[0]!
    expect(alive(childPid)).toBe(true)
    watchdog.kill('SIGTERM')
    await sleep(1000)
    expect(watchdog.exitCode !== null || watchdog.signalCode !== null).toBe(true)
    expect(await waitGone(childPid)).toBe(true)
  }, 20000)

  it('场景3：argv 语义与 spawnWatchdog 的读取位置一致（argv[1]）', () => {
    const stdout = execSync(`${process.execPath} -e 'console.log(process.argv.join("|"))' hello world`, {
      encoding: 'utf8',
    })
    expect(stdout.trim().split('|')).toHaveLength(3)
    expect(stdout).toContain('hello')
  })
})
