/**
 * WakeLockManager 单测（注入 fake isSupported/request/isVisible/subscribeVisibility）。
 */
import { describe, expect, it, vi } from 'vitest'
import { isWebWakeLockEnabled, setWebWakeLockEnabled, WakeLockManager, type WakeLockState } from '../src/client/wake-lock.js'

/** localStorage stub（node 环境无 localStorage）。 */
function stubStorage(initial: Record<string, string> = {}): { get: (k: string) => string | null; set: (k: string, v: string) => void } {
  let data = { ...initial }
  return {
    get: (k) => (k in data ? data[k] ?? null : null),
    set: (k, v) => {
      data[k] = v
    },
  }
}

/** 可控 fake 管理器环境。 */
function makeManager(opts: { supported?: boolean; requestResult?: 'sentinel' | 'null' | 'error' } = {}) {
  const visibility = { visible: true }
  const listeners = new Set<() => void>()
  const sentinel: WakeLockSentinel = {
    released: false,
    release: vi.fn(async () => {
      sentinel.released = true
    }),
    addEventListener: (type, listener) => {
      if (type === 'release') releaseListeners.add(listener)
    },
    removeEventListener: () => {},
    type: 'screen',
  }
  const releaseListeners = new Set<EventListenerOrEventListenerObject>()
  const request = vi.fn(async () => {
    if (opts.requestResult === 'null') return null
    if (opts.requestResult === 'error') throw new Error('request failed')
    return sentinel
  })
  const manager = new WakeLockManager({
    isSupported: () => opts.supported !== false,
    request,
    isVisible: () => visibility.visible,
    subscribeVisibility: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
  const fireVisibility = (next: boolean): void => {
    visibility.visible = next
    for (const l of listeners) l()
  }
  return { manager, sentinel, request, fireVisibility, releaseListeners }
}

describe('WakeLockManager', () => {
  it('关闭（setEnabled(false)）→ 即使有任务也不申请锁', async () => {
    const { manager, request } = makeManager()
    manager.setEnabled(false)
    manager.setTaskActive(true)
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(manager.state).toBe('disabled')
  })

  it('开启 + 有任务 + 可见 → 持锁', async () => {
    const { manager, request } = makeManager()
    manager.setEnabled(true)
    manager.setTaskActive(true)
    await flush()
    expect(request).toHaveBeenCalledTimes(1)
    expect(manager.state).toBe('holding')
  })

  it('任务结束 → 放锁（idle）', async () => {
    const { manager, sentinel } = makeManager()
    manager.setEnabled(true)
    manager.setTaskActive(true)
    await flush()
    expect(manager.state).toBe('holding')
    manager.setTaskActive(false)
    await flush()
    expect(manager.state).toBe('idle')
    expect(sentinel.release).toHaveBeenCalled()
  })

  it('无任务 → 不申请锁', async () => {
    const { manager, request } = makeManager()
    manager.setEnabled(true)
    expect(manager.state).toBe('idle')
    await flush()
    expect(request).not.toHaveBeenCalled()
  })

  it('页面隐藏 → hidden；回前台自动重取', async () => {
    const { manager, request, fireVisibility } = makeManager()
    manager.setEnabled(true)
    manager.setTaskActive(true)
    await flush()
    expect(manager.state).toBe('holding')

    fireVisibility(false)
    expect(manager.state).toBe('hidden')

    fireVisibility(true)
    await flush()
    expect(request).toHaveBeenCalledTimes(2)
    expect(manager.state).toBe('holding')
  })

  it('申请失败 → request-error', async () => {
    const { manager } = makeManager({ requestResult: 'error' })
    manager.setEnabled(true)
    manager.setTaskActive(true)
    await flush()
    expect(manager.state).toBe('request-error')
  })

  it('申请返回 null → request-error', async () => {
    const { manager } = makeManager({ requestResult: 'null' })
    manager.setEnabled(true)
    manager.setTaskActive(true)
    await flush()
    expect(manager.state).toBe('request-error')
  })

  it('浏览器不支持 → unsupported', () => {
    const { manager } = makeManager({ supported: false })
    expect(manager.state).toBe('unsupported')
  })

  it('dispose 释放锁并清订阅', async () => {
    const { manager, sentinel } = makeManager()
    manager.setEnabled(true)
    manager.setTaskActive(true)
    await flush()
    manager.dispose()
    expect(sentinel.release).toHaveBeenCalled()
  })

  it('申请在途时重复刷新不重复申请', async () => {
    let resolveRequest!: (sentinel: WakeLockSentinel | null) => void
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((resolve) => { resolveRequest = resolve }))
    const { sentinel } = makeSentinel()
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => true,
      subscribeVisibility: () => () => {},
    })
    manager.setTaskActive(true)
    manager.setTaskActive(true)
    manager.setEnabled(true)
    expect(request).toHaveBeenCalledTimes(1)
    resolveRequest(sentinel)
    await flush()
    expect(manager.state).toBe('holding')
  })

  it('任务在申请在途时结束 → 迟到 sentinel 立即释放', async () => {
    let resolveRequest!: (sentinel: WakeLockSentinel | null) => void
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((resolve) => { resolveRequest = resolve }))
    const { sentinel, release } = makeSentinel()
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => true,
      subscribeVisibility: () => () => {},
    })
    manager.setTaskActive(true)
    manager.setTaskActive(false)
    resolveRequest(sentinel)
    await flush()
    expect(release).toHaveBeenCalled()
    expect(manager.state).toBe('idle')
  })

  it('页面隐藏时在途申请迟到 sentinel 释放且保持 hidden', async () => {
    let visibilityListener = (): void => {}
    let visible = true
    let resolveRequest!: (sentinel: WakeLockSentinel | null) => void
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((resolve) => { resolveRequest = resolve }))
    const { sentinel, release } = makeSentinel()
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => visible,
      subscribeVisibility: (listener) => {
        visibilityListener = listener
        return () => {}
      },
    })
    manager.setTaskActive(true)
    visible = false
    visibilityListener()
    resolveRequest(sentinel)
    await flush()
    expect(release).toHaveBeenCalled()
    expect(manager.state).toBe('hidden')
  })

  it('申请在途中任务结束后的失败不变成 request-error', async () => {
    let rejectRequest!: (error: Error) => void
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((_resolve, reject) => { rejectRequest = reject }))
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => true,
      subscribeVisibility: () => () => {},
    })
    manager.setTaskActive(true)
    manager.setTaskActive(false)
    rejectRequest(new Error('aborted'))
    await flush()
    expect(manager.state).toBe('idle')
  })

  it('卸载时申请在途 → 迟到 sentinel 释放且不再通知或续订', async () => {
    let resolveRequest!: (sentinel: WakeLockSentinel | null) => void
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((resolve) => { resolveRequest = resolve }))
    const { sentinel, release } = makeSentinel()
    let unsubscribed = false
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => true,
      subscribeVisibility: () => () => { unsubscribed = true },
    })
    const listener = vi.fn()
    manager.subscribe(listener)
    manager.setTaskActive(true)
    manager.dispose()
    expect(unsubscribed).toBe(true)
    listener.mockClear()
    resolveRequest(sentinel)
    await flush()
    expect(release).toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    expect(manager.state).not.toBe('holding')
    manager.setTaskActive(true)
    manager.setEnabled(true)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('两代申请乱序：第 2 代先完成，第 1 代迟到释放且不覆盖当前锁', async () => {
    const resolves: Array<(sentinel: WakeLockSentinel | null) => void> = []
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((resolve) => { resolves.push(resolve) }))
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => true,
      subscribeVisibility: () => () => {},
    })
    const gen1 = makeSentinel()
    const gen2 = makeSentinel()
    manager.setTaskActive(true)
    expect(request).toHaveBeenCalledTimes(1)
    manager.setTaskActive(false)
    manager.setTaskActive(true)
    expect(request).toHaveBeenCalledTimes(2)

    resolves[1]?.(gen2.sentinel)
    await flush()
    expect(manager.state).toBe('holding')
    expect(gen2.release).not.toHaveBeenCalled()

    resolves[0]?.(gen1.sentinel)
    await flush()
    expect(gen1.release).toHaveBeenCalledTimes(1)
    expect(gen2.release).not.toHaveBeenCalled()
    expect(manager.state).toBe('holding')

    manager.setTaskActive(false)
    await flush()
    expect(gen2.release).toHaveBeenCalledTimes(1)
    expect(gen1.release).toHaveBeenCalledTimes(1)
    expect(manager.state).toBe('idle')
  })

  it('两代申请乱序：第 1 代先完成立即释放，第 2 代后完成持有', async () => {
    const resolves: Array<(sentinel: WakeLockSentinel | null) => void> = []
    const request = vi.fn(() => new Promise<WakeLockSentinel | null>((resolve) => { resolves.push(resolve) }))
    const manager = new WakeLockManager({
      isSupported: () => true,
      request,
      isVisible: () => true,
      subscribeVisibility: () => () => {},
    })
    const gen1 = makeSentinel()
    const gen2 = makeSentinel()
    manager.setTaskActive(true)
    expect(request).toHaveBeenCalledTimes(1)
    manager.setTaskActive(false)
    manager.setTaskActive(true)
    expect(request).toHaveBeenCalledTimes(2)

    resolves[0]?.(gen1.sentinel)
    await flush()
    expect(gen1.release).toHaveBeenCalledTimes(1)
    expect(manager.state).not.toBe('holding')

    resolves[1]?.(gen2.sentinel)
    await flush()
    expect(manager.state).toBe('holding')
    expect(gen2.release).not.toHaveBeenCalled()

    manager.setTaskActive(false)
    await flush()
    expect(gen2.release).toHaveBeenCalledTimes(1)
    expect(gen1.release).toHaveBeenCalledTimes(1)
    expect(manager.state).toBe('idle')
  })
})

/** 可控 fake sentinel。 */
function makeSentinel(): { sentinel: WakeLockSentinel; release: ReturnType<typeof vi.fn> } {
  const release = vi.fn(async () => {})
  const sentinel = {
    released: false,
    release,
    addEventListener: () => {},
    removeEventListener: () => {},
    type: 'screen',
  } as unknown as WakeLockSentinel
  return { sentinel, release }
}

/** 排空 promise 链的微任务（request → then → catch 需要多个 tick）。 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('localStorage 开关', () => {
  it('默认开；写入 false 后为关', () => {
    const storage = stubStorage()
    const get = vi.fn((k: string) => storage.get(k))
    const set = vi.fn((k: string, v: string) => storage.set(k, v))
    // @ts-expect-error 测试注入 localStorage stub
    vi.stubGlobal('localStorage', { getItem: get, setItem: set })

    expect(isWebWakeLockEnabled()).toBe(true)
    setWebWakeLockEnabled(false)
    expect(isWebWakeLockEnabled()).toBe(false)
    expect(set).toHaveBeenCalledWith('dsh-awake.webWakeLock', 'false')

    vi.unstubAllGlobals()
  })

  it('localStorage 不可用（隐私模式）→ 默认开、写入静默', () => {
    // @ts-expect-error 无 localStorage
    vi.stubGlobal('localStorage', undefined)
    expect(isWebWakeLockEnabled()).toBe(true)
    setWebWakeLockEnabled(false) // 不抛
    vi.unstubAllGlobals()
  })
})
