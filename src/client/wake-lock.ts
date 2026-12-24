/**
 * dsh-awake —— 浏览器半核心逻辑：Screen Wake Lock 管理器（沿用 0.1.1 逻辑）。
 *
 * 规则：
 *   - 开关是「每浏览器」状态，走 localStorage（键 dsh-awake.webWakeLock，默认开），
 *     不进配置文件（与 2.4 服务端方式完全独立）；
 *   - 有任务在运行且页面可见时持有 `navigator.wakeLock.request('screen')`；
 *   - 页面切到后台时浏览器会自动释放锁，`visibilitychange` 回到前台后自动重取；
 *   - 同一时刻只允许一个申请在途；条件变化或卸载会让迟到的 sentinel 立即释放；
 *   - 所有状态变化都会通知订阅者。
 *
 * 本管理器不渲染任何 UI：由 client 半在后台驱动（见 index.ts）。
 */
import { LOCALSTORAGE_KEY } from '../shared/constants.js'

export type WakeLockState =
  | 'unsupported' // 浏览器不支持 Screen Wake Lock API
  | 'disabled' // 本浏览器关闭了浏览器防休眠
  | 'idle' // 已启用，但当前没有任务在运行
  | 'holding' // 已启用、有任务运行、锁已持有
  | 'hidden' // 已启用、有任务运行，但页面在后台（锁被浏览器自动释放）
  | 'request-error' // 已启用、有任务运行，但申请锁失败

/** 读取本浏览器的开关（默认开）。 */
export function isWebWakeLockEnabled(): boolean {
  try {
    return localStorage.getItem(LOCALSTORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

/** 写入本浏览器的开关（仅本浏览器生效）。 */
export function setWebWakeLockEnabled(value: boolean): void {
  try {
    localStorage.setItem(LOCALSTORAGE_KEY, String(value))
  } catch {
    // 隐私模式等场景 localStorage 不可用，忽略
  }
}

export interface WakeLockManagerOptions {
  /** 是否支持获取锁的探测函数（测试可注入）。 */
  isSupported?: () => boolean
  /** 获取锁的工厂函数（测试可注入）。 */
  request?: () => Promise<WakeLockSentinel | null>
  /** 当前页面是否可见（测试可注入）。 */
  isVisible?: () => boolean
  /** 订阅 visibilitychange（测试可注入）。 */
  subscribeVisibility?: (listener: () => void) => () => void
}

export class WakeLockManager {
  private enabled = true
  private taskActive = false
  private sentinel: WakeLockSentinel | null = null
  private requestFailed = false
  private pending = false
  private requestSeq = 0
  private disposed = false
  private readonly listeners = new Set<() => void>()

  private readonly supported: boolean
  private readonly request: () => Promise<WakeLockSentinel | null>
  private readonly subscribeVisibility: (listener: () => void) => () => void
  private visible: boolean
  private unsubscribeVisibility: (() => void) | null = null

  constructor(options: WakeLockManagerOptions = {}) {
    this.supported = options.isSupported
      ? options.isSupported()
      : typeof navigator !== 'undefined' && 'wakeLock' in navigator && navigator.wakeLock !== undefined
    this.request =
      options.request ??
      (async () => {
        const sentinel = await navigator.wakeLock.request('screen')
        return sentinel
      })
    this.subscribeVisibility = options.subscribeVisibility ?? ((listener) => {
      if (typeof document === 'undefined') return () => {}
      document.addEventListener('visibilitychange', listener)
      return () => document.removeEventListener('visibilitychange', listener)
    })
    this.visible = options.isVisible
      ? options.isVisible()
      : typeof document === 'undefined' || document.visibilityState === 'visible'
    this.unsubscribeVisibility = this.subscribeVisibility(() => {
      if (this.disposed) return
      this.visible =
        options.isVisible !== undefined
          ? options.isVisible()
          : document.visibilityState === 'visible'
      if (this.visible) {
        this.refresh()
      } else {
        void this.releaseLock()
      }
    })
  }

  /** 当前 UI 状态。 */
  get state(): WakeLockState {
    if (!this.supported) return 'unsupported'
    if (!this.enabled) return 'disabled'
    if (!this.taskActive) return 'idle'
    if (!this.visible) return 'hidden'
    if (this.sentinel !== null) return 'holding'
    return this.requestFailed ? 'request-error' : 'idle'
  }

  /** 设置浏览器防休眠开关（来自 localStorage）。 */
  setEnabled(value: boolean): void {
    if (this.disposed) return
    this.enabled = value
    this.refresh()
  }

  /** 任务运行状态变化（来自会话列表的 running 汇总）。 */
  setTaskActive(active: boolean): void {
    if (this.disposed) return
    this.taskActive = active
    if (!active) {
      void this.releaseLock()
    } else {
      this.refresh()
    }
  }

  /** 订阅状态变化；返回取消订阅函数。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 释放所有资源（插件卸载时调用）。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeVisibility?.()
    this.unsubscribeVisibility = null
    this.listeners.clear()
    void this.releaseLock()
  }

  /** 按当前条件重新对账锁状态。 */
  private refresh(): void {
    if (this.disposed) return
    if (!this.supported || !this.enabled || !this.taskActive || !this.visible) {
      void this.releaseLock()
      return
    }
    if (this.sentinel !== null || this.pending) return
    this.requestFailed = false
    const seq = ++this.requestSeq
    this.pending = true
    void this.request()
      .then((sentinel) => {
        if (this.disposed || seq !== this.requestSeq) {
          if (sentinel !== null && sentinel !== undefined) {
            void sentinel.release().catch(() => {})
          }
          return
        }
        this.pending = false
        if (sentinel === null || sentinel === undefined) {
          this.requestFailed = true
          this.emit()
          return
        }
        if (!this.supported || !this.enabled || !this.taskActive || !this.visible) {
          void sentinel.release().catch(() => {})
          this.emit()
          return
        }
        this.sentinel = sentinel
        sentinel.addEventListener('release', () => {
          if (this.sentinel === sentinel) this.sentinel = null
          this.emit()
        })
        this.emit()
      })
      .catch(() => {
        if (this.disposed || seq !== this.requestSeq) return
        this.pending = false
        this.requestFailed = true
        this.emit()
      })
  }

  private async releaseLock(): Promise<void> {
    this.requestSeq += 1
    this.pending = false
    const sentinel = this.sentinel
    this.sentinel = null
    if (sentinel !== null) {
      try {
        await sentinel.release()
      } catch {
        // 浏览器已释放则忽略
      }
    }
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // 订阅者异常不影响管理器
      }
    }
  }
}
