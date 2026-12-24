/**
 * 真实 Cordis Context 挂载测试：验证 session/event 订阅、connection.fetch.register
 * 路由注册与状态接口、settings.configure 页面策略；使用 mode=off，不触碰真实电源控制。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'
import { RPC_ROUTE_PATH } from '../src/shared/constants.js'
import type { ConnectionFetchRoute } from '../src/host/context.js'

const wait = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function callRpc(route: ConnectionFetchRoute, method: string, payload: unknown = {}): Promise<{
  ok: boolean
  value?: Record<string, unknown>
  error?: { code: string; message: string }
}> {
  const request = new Request(`http://127.0.0.1:3080${RPC_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, payload }),
  })
  const response = await route.fetch(request)
  expect(response.status).toBe(200)
  return (await response.json()) as {
    ok: boolean
    value?: Record<string, unknown>
    error?: { code: string; message: string }
  }
}

describe('host 半真实 Cordis 挂载（mode=off）', () => {
  it('注册精确路由、settings.configure、会话事件更新 openTurns，卸载幂等', async () => {
    const ctx = new Context()
    const routes: ConnectionFetchRoute[] = []
    const configure = vi.fn(() => () => {})

    ctx.provide('settings', { configure })
    ctx.provide('connection', {
      fetch: {
        register: (route: ConnectionFetchRoute) => {
          routes.push(route)
          return () => {}
        },
      },
    })

    const fiber = await ctx.plugin(plugin, {
      version: 2,
      platform: 'linux',
      mode: 'off',
      config: {},
    })
    await wait()

    expect(configure).toHaveBeenCalledWith({ auto: false }, expect.anything())
    expect(routes).toHaveLength(1)
    const route = routes[0]!
    expect(route.path).toBe(RPC_ROUTE_PATH)
    expect(route.methods).toEqual(['POST'])
    expect(route.requestBody).toBe('buffered')

    const initial = await callRpc(route, 'awake.status')
    expect(initial.ok).toBe(true)
    expect(initial.value).toMatchObject({ selected: null, openTurns: 0, active: false, desktop: false })

    ctx.emit('session/event', {}, { type: 'turn/start' })
    const during = await callRpc(route, 'awake.status')
    expect(during.value).toMatchObject({ openTurns: 1 })

    ctx.emit('session/event', {}, { type: 'turn/end' })
    const after = await callRpc(route, 'awake.status')
    expect(after.value).toMatchObject({ openTurns: 0 })

    const bad = await callRpc(route, 'awake.nope')
    expect(bad.ok).toBe(false)
    expect(bad.error?.code).toBe('bad-request')

    await fiber.dispose()
    await fiber.dispose()
  })
})
