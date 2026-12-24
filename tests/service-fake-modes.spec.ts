/**
 * AwakeService 测试：用替代方式（fake 电源控制）验证配置写入、试运行、
 * 会话事件引用计数、回退链、常开开关、volatile 更新与卸载清理，不调用真实电源命令。
 */
import { describe, expect, it } from 'vitest'
import { AwakeService } from '../src/host/service.js'
import type { ConfigEditorService, HostContext, LoggerLike } from '../src/host/context.js'
import type { ModeSession, PlatformRegistry, WakeMode } from '../src/modes/index.js'

const silentLogger: LoggerLike = { info: () => {}, warn: () => {}, error: () => {} }

interface FakeModeState {
  readonly starts: Array<{ id: string; config: Record<string, unknown> }>
  readonly stops: string[]
  readonly active: Map<string, boolean>
}

function fakeMode(
  id: string,
  state: FakeModeState,
  opts: { available?: boolean; startError?: string; isDefault?: boolean } = {},
): WakeMode {
  return {
    id,
    name: id,
    description: `${id} description`,
    default: opts.isDefault === true,
    fields: id === 'systemd' ? [{ type: 'input', key: 'why', title: 'why', default: 'default-why' }] : [],
    isAvailable: () => (opts.available === false ? { ok: false, reason: `${id} unavailable` } : { ok: true }),
    start: async (config) => {
      state.starts.push({ id, config })
      if (opts.startError !== undefined) throw new Error(opts.startError)
      state.active.set(id, true)
      return {
        description: `${id} session`,
        isActive: () => state.active.get(id) === true,
        stop: async () => {
          state.active.set(id, false)
          state.stops.push(id)
        },
      } satisfies ModeSession
    },
  }
}

function makeRegistry(overrides: { systemd?: Parameters<typeof fakeMode>[2]; gnome?: Parameters<typeof fakeMode>[2] } = {}) {
  const state: FakeModeState = { starts: [], stops: [], active: new Map() }
  const systemd = fakeMode('systemd', state, { isDefault: true, ...overrides.systemd })
  const gnome = fakeMode('gnome-gsettings', state, overrides.gnome)
  const registry: PlatformRegistry = {
    platform: 'linux',
    order: ['systemd', 'gnome-gsettings'],
    defaultMode: 'systemd',
    modes: { systemd, 'gnome-gsettings': gnome },
  }
  return { registry, state }
}

interface Harness {
  readonly service: AwakeService
  readonly source: Record<string, unknown>
  readonly registry: PlatformRegistry
  readonly state: FakeModeState
  emitSession(type: string): void
  emit(event: string): void
  configureCalls: unknown[]
  unload(): void
}

function makeHarness(
  initial: Record<string, unknown>,
  overrides: { systemd?: Parameters<typeof fakeMode>[2]; gnome?: Parameters<typeof fakeMode>[2] } = {},
): Harness {
  const source: Record<string, unknown> = { ...initial }
  const { registry, state } = makeRegistry(overrides)
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
  const disposers: Array<() => void> = []
  const configureCalls: unknown[] = []

  const editor: ConfigEditorService = {
    edit: async (_entry, change) => {
      const next = change({ ...source }, {})
      for (const key of Object.keys(source)) delete source[key]
      Object.assign(source, next)
    },
  }
  const settings = {
    configure: (presentation: unknown) => {
      configureCalls.push(presentation)
      return () => {}
    },
  }

  const makeContext = (): HostContext => ({
    logger: silentLogger,
    fiber: { entry: { options: { id: 'dsh-awake', config: source } } },
    effect: (dispose) => {
      const cleanup = dispose()
      if (typeof cleanup === 'function') disposers.push(cleanup as () => void)
      return cleanup
    },
    on: (event, listener) => {
      ;(listeners[event] ??= []).push(listener)
      return () => {}
    },
    get: () => undefined,
    inject: (services, callback) => {
      const sctx: Record<string, unknown> = {
        on: () => {},
        effect: (dispose: () => void) => {
          const cleanup = dispose()
          if (typeof cleanup === 'function') disposers.push(cleanup as () => void)
          return cleanup
        },
      }
      if (services.includes('configEditor')) sctx.configEditor = editor
      if (services.includes('settings')) sctx.settings = settings
      callback(sctx as never)
    },
  })

  const ctx = makeContext()
  const service = new AwakeService(ctx, source, { registry })

  return {
    service,
    source,
    registry,
    state,
    configureCalls,
    emitSession: (type) => {
      for (const listener of listeners['session/event'] ?? []) listener({}, { type })
    },
    emit: (event) => {
      for (const listener of listeners[event] ?? []) listener()
    },
    unload: () => {
      for (const dispose of [...disposers].reverse()) dispose()
    },
  }
}

const wait = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(process.platform !== 'linux')('AwakeService（替代电源控制）', () => {
  it('select 写配置并试运行 start→stop，不残留', async () => {
    const h = makeHarness({ version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } })
    const res = await h.service.select('systemd', { why: 'fake-why' })
    expect(h.source).toEqual({
      version: 2,
      platform: 'linux',
      mode: 'systemd',
      config: { why: 'fake-why' },
    })
    expect(h.state.starts).toEqual([{ id: 'systemd', config: { why: 'fake-why' } }])
    expect(h.state.stops).toEqual(['systemd'])
    expect(res.status.selected).toBe('systemd')
    expect(res.status.active).toBe(false)
    expect(res.test).toEqual({ ok: true, description: 'systemd session' })
  })

  it('select 不可用方式 → 已保存但试运行返回原因，不启动', async () => {
    const h = makeHarness(
      { version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } },
      { gnome: { available: false } },
    )
    const res = await h.service.select('gnome-gsettings', {})
    expect(h.source.mode).toBe('gnome-gsettings')
    expect(h.state.starts).toHaveLength(0)
    expect(res.test).toEqual({ ok: false, reason: 'gnome-gsettings unavailable' })
  })

  it('select off → 写 off 且无试运行', async () => {
    const h = makeHarness({ version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } })
    const res = await h.service.select('off', {})
    expect(h.source.mode).toBe('off')
    expect(res.status.selected).toBeNull()
    expect(res.test).toBeNull()
    expect(h.state.starts).toHaveLength(0)
  })

  it('会话事件引用计数：turn/start 0→1 启动，嵌套计数，1→0 释放', async () => {
    const h = makeHarness({ version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } })
    h.emitSession('turn/start')
    await wait()
    expect(h.state.starts.map((s) => s.id)).toEqual(['systemd'])
    expect(h.service.status()).toMatchObject({ active: true, openTurns: 1, effective: 'systemd' })

    h.emitSession('turn/start')
    h.emitSession('turn/end')
    await wait()
    expect(h.state.starts).toHaveLength(1)
    expect(h.state.stops).toHaveLength(0)
    expect(h.service.status().openTurns).toBe(1)

    h.emitSession('turn/end')
    await wait()
    expect(h.state.stops).toEqual(['systemd'])
    expect(h.service.status()).toMatchObject({ active: false, openTurns: 0, effective: null })
  })

  it('首选启动失败 → 回退到下一个方式并记录 attempts', async () => {
    const h = makeHarness(
      { version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } },
      { systemd: { startError: 'denied' } },
    )
    h.emitSession('turn/start')
    await wait()
    const status = h.service.status()
    expect(status.effective).toBe('gnome-gsettings')
    expect(status.active).toBe(true)
    expect(status.attempts).toEqual([
      { id: 'systemd', ok: false, reason: 'denied' },
      { id: 'gnome-gsettings', ok: true },
    ])
    h.emitSession('turn/end')
    await wait()
    expect(h.state.stops).toEqual(['gnome-gsettings'])
  })

  it('常开防休眠：写入内存状态，不写配置；开启即拿锁，关闭放锁', async () => {
    const h = makeHarness({ version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } })
    const on = await h.service.setAlwaysOn(true)
    expect(on).toMatchObject({ alwaysOn: true, active: true, openTurns: 0 })
    expect(h.source).not.toHaveProperty('alwaysOn')
    expect(h.state.starts.map((s) => s.id)).toEqual(['systemd'])

    const off = await h.service.setAlwaysOn(false)
    expect(off).toMatchObject({ alwaysOn: false, active: false })
    expect(h.state.stops).toEqual(['systemd'])
  })

  it('loader/volatile-update 触发重新解析配置；卸载无条件放锁', async () => {
    const h = makeHarness({ version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } })
    expect(h.configureCalls).toEqual([{ auto: false }])

    h.source.platform = 'linux'
    h.source.mode = 'gnome-gsettings'
    h.emit('loader/volatile-update')
    await wait()
    expect(h.service.status().selected).toBe('gnome-gsettings')

    h.emitSession('turn/start')
    await wait()
    expect(h.service.status().active).toBe(true)
    h.unload()
    await wait()
    expect(h.state.stops).toEqual(['gnome-gsettings'])
    expect(h.service.status().active).toBe(false)
  })

  it('设置页状态可读 fake 方式列表与配置', async () => {
    const h = makeHarness({ version: 2, platform: 'linux', mode: 'systemd', config: { why: 'default-why' } })
    const status = h.service.status()
    expect(status.modes.map((mode) => [mode.id, mode.available])).toEqual([
      ['systemd', true],
      ['gnome-gsettings', true],
    ])
    expect(status.config).toEqual({ why: 'default-why' })
    expect(status.version).toMatchObject({ current: expect.any(String), loaded: expect.any(String) })
  })
})
