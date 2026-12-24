/**
 * 从指定 tgz 读取 lib/client.js，在隔离的替代服务环境中执行 ModuleLoader 工厂，
 * 验证 client 半的挂载（locale/slots/sessions/Wake Lock）与卸载释放。
 * 用法：node scripts/verify-client-factory.mjs --tgz <tgz>
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const tgzIndex = args.indexOf('--tgz')
if (tgzIndex === -1) throw new Error('--tgz is required')
const archive = args[tgzIndex + 1]
if (archive === undefined || archive.startsWith('--')) throw new Error('missing value for --tgz')
const archivePath = resolve(archive)
const archiveStat = statSync(archivePath)

function readArchiveFile(member) {
  const result = spawnSync('tar', ['-xOzf', archivePath, `package/${member}`], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`tar extract package/${member} failed: ${result.stderr}`)
  return result.stdout
}

const packageJson = JSON.parse(readArchiveFile('package.json'))
const bundleSource = readArchiveFile('lib/client.js')
const requireFromRepo = createRequire(resolve(repoRoot, 'package.json'))
const react = requireFromRepo('react')
const jsxRuntime = requireFromRepo('react/jsx-runtime')

const styleTags = []
const visibilityListeners = new Set()
const documentStub = {
  visibilityState: 'visible',
  addEventListener(type, listener) {
    if (type === 'visibilitychange') visibilityListeners.add(listener)
  },
  removeEventListener(type, listener) {
    if (type === 'visibilitychange') visibilityListeners.delete(listener)
  },
  querySelector(selector) {
    const match = /^style\[data-plugin-css="([^"]+)"\]$/.exec(selector)
    if (match === null) return null
    return styleTags.find((tag) => tag.dataset.pluginCss === match[1]) ?? null
  },
  querySelectorAll(selector) {
    const match = /^style\[data-plugin="([^"]+)"\]$/.exec(selector)
    if (match === null) return []
    return styleTags.filter((tag) => tag.dataset.plugin === match[1])
  },
  createElement(tagName) {
    const tag = {
      tagName,
      dataset: {},
      textContent: '',
      remove() {
        const index = styleTags.indexOf(tag)
        if (index >= 0) styleTags.splice(index, 1)
      },
    }
    return tag
  },
  head: {
    appendChild(tag) {
      styleTags.push(tag)
      return tag
    },
  },
}

const sentinels = []
let requestCount = 0
const createSentinel = () => {
  const releaseListeners = new Set()
  const sentinel = {
    type: 'screen',
    released: false,
    releaseCalls: 0,
    async release() {
      sentinel.releaseCalls += 1
      sentinel.released = true
      for (const listener of releaseListeners) listener()
    },
    addEventListener(type, listener) {
      if (type === 'release') releaseListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'release') releaseListeners.delete(listener)
    },
  }
  return sentinel
}
const navigatorStub = {
  wakeLock: {
    async request() {
      requestCount += 1
      const sentinel = createSentinel()
      sentinels.push(sentinel)
      return sentinel
    },
  },
}
const storage = new Map()
const localStorageStub = {
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null
  },
  setItem(key, value) {
    storage.set(key, String(value))
  },
  removeItem(key) {
    storage.delete(key)
  },
}
let registered
const windowStub = {
  __ModuleLoader__: {
    load(handoff) {
      registered = handoff
    },
  },
}
const sandbox = {
  window: windowStub,
  document: documentStub,
  navigator: navigatorStub,
  localStorage: localStorageStub,
  location: { origin: 'http://localhost' },
  fetch: async () => { throw new Error('unexpected network fetch during client factory verification') },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  console,
}
const context = vm.createContext(sandbox)
vm.runInContext(bundleSource, context, { filename: 'package/lib/client.js' })

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

assert(registered !== undefined, 'client bundle did not call __ModuleLoader__.load')
assert(registered.id === packageJson.name, `registration id ${registered.id} != package name ${packageJson.name}`)
assert(typeof registered.factory === 'function', 'registration factory is not a function')
const requireFn = (specifier) => {
  if (specifier === 'react') return react
  if (specifier === 'react/jsx-runtime') return jsxRuntime
  if (specifier === 'react/jsx-dev-runtime') return requireFromRepo('react/jsx-dev-runtime')
  throw new Error(`unexpected factory require: ${specifier}`)
}
requireFn.async = async (specifier) => requireFn(specifier)
const clientExports = registered.factory(requireFn)
assert(clientExports.name === 'dsh-awake', `client name ${String(clientExports.name)} != dsh-awake`)
assert(Array.isArray(clientExports.inject), 'client exports.inject is not an array')
assert(JSON.stringify(clientExports.inject) === JSON.stringify(['slots', 'sessions', 'locale']), `unexpected DI inject: ${JSON.stringify(clientExports.inject)}`)
assert(typeof clientExports.apply === 'function', 'client exports.apply is not a function')

const disposers = []
const effect = (fn, label) => {
  const cleanup = fn()
  let called = false
  const disposer = () => {
    if (called) return undefined
    called = true
    return typeof cleanup === 'function' ? cleanup() : undefined
  }
  disposers.push({ label, disposer })
  return disposer
}
const sessionState = { running: true }
const sessionListeners = new Set()
let sessionUnsubscribeCount = 0
const localeRegistrations = []
let localeDisposeCount = 0
const slotRegistrations = []
let slotDisposeCount = 0
const ctx = {
  effect,
  locale: {
    register(namespace, dicts) {
      localeRegistrations.push({ namespace, locales: Object.keys(dicts) })
      return () => { localeDisposeCount += 1 }
    },
    bind(namespace) {
      return (key) => `${namespace}:${key}`
    },
  },
  sessions: {
    list: {
      getSnapshot: () => ({ byId: sessionState.running ? { sessionA: { running: true } } : {} }),
      subscribe(listener) {
        sessionListeners.add(listener)
        return () => {
          sessionListeners.delete(listener)
          sessionUnsubscribeCount += 1
        }
      },
    },
  },
  slots: {
    inject(key, callback) {
      return effect(() => callback(), `slots.inject(${key})`)
    },
    register(options, component) {
      const record = { options, component, disposed: false }
      slotRegistrations.push(record)
      return () => {
        if (!record.disposed) {
          record.disposed = true
          slotDisposeCount += 1
        }
      }
    },
  },
}

const flush = (ms = 20) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
clientExports.apply(ctx)
await flush()

assert(localeRegistrations.length === 1, `expected 1 locale registration, got ${localeRegistrations.length}`)
assert(localeRegistrations[0].namespace === 'settings.awake', 'locale namespace mismatch')
assert(localeRegistrations[0].locales.includes('zh') && localeRegistrations[0].locales.includes('en'), 'locale dictionaries missing zh/en')
assert(slotRegistrations.length === 1, `expected 1 slot registration, got ${slotRegistrations.length}`)
const slot = slotRegistrations[0]
assert(slot.options.name === 'settings.section' && slot.options.id === 'dsh-awake', 'slot registration options mismatch')
assert(typeof slot.component === 'function', 'slot component is not a function')
assert(typeof slot.options.label === 'function' && slot.options.label().includes('sectionLabel'), 'slot label thunk mismatch')
const injected = slot.options.inject()
assert(typeof injected.api?.status === 'function' && typeof injected.api?.select === 'function', 'slot inject api missing')
assert(typeof injected.manager?.setTaskActive === 'function', 'slot inject manager missing')
assert(typeof injected.t === 'function', 'slot inject t missing')
assert(styleTags.length === 1 && styleTags[0].dataset.plugin === 'dsh-awake', 'style tag missing or not owned by plugin')
assert(styleTags[0].dataset.pluginCss === 'dsh-awake/settings.css', 'style tag id mismatch')
const mountedStyles = styleTags.map((tag) => ({ plugin: tag.dataset.plugin, pluginCss: tag.dataset.pluginCss }))
assert(sessionListeners.size === 1, 'session list subscription missing')
assert(visibilityListeners.size === 1, 'visibility subscription missing')
assert(requestCount === 1 && sentinels.length === 1, `expected 1 wake lock request, got ${requestCount}`)
assert(sentinels[0].released === false, 'wake lock should be held while task running')

sessionState.running = false
for (const listener of [...sessionListeners]) listener()
await flush()
assert(sentinels[0].released === true, 'wake lock was not released when task ended')

sessionState.running = true
for (const listener of [...sessionListeners]) listener()
await flush()
assert(requestCount === 2 && sentinels.length === 2, 'wake lock was not re-requested when task started again')
assert(sentinels[1].released === false, 'second wake lock should be held')

for (const { disposer } of [...disposers].reverse()) disposer()
await flush()
assert(localeDisposeCount >= 1, 'locale dictionary was not disposed')
assert(slotDisposeCount === 1 && slot.disposed === true, 'slot registration was not disposed')
assert(styleTags.length === 0, 'owned style tag was not removed on unload')
assert(sessionListeners.size === 0 && sessionUnsubscribeCount >= 1, 'session subscription was not released')
assert(visibilityListeners.size === 0, 'visibility listener was not removed on unload')
assert(sentinels[1].released === true && sentinels[1].releaseCalls === 1, 'held wake lock was not released exactly once on unload')
assert(sentinels[0].releaseCalls === 1, 'first wake lock release count unexpected')

console.log(JSON.stringify({
  ok: true,
  archive: {
    path: archivePath,
    name: packageJson.name,
    version: packageJson.version,
    size: archiveStat.size,
    inode: archiveStat.ino,
    mtimeMs: archiveStat.mtimeMs,
  },
  registration: { id: registered.id, factory: 'function' },
  reactVersion: react.version,
  exports: { name: clientExports.name, inject: clientExports.inject },
  mount: {
    locale: localeRegistrations,
    slot: { name: slot.options.name, id: slot.options.id, component: 'function' },
    styles: mountedStyles,
    sessionSubscriptions: 1,
    visibilitySubscriptions: 1,
    wakeLockRequests: requestCount,
  },
  release: {
    localeDisposeCount,
    slotDisposeCount,
    styleTagsRemaining: styleTags.length,
    sessionListenersRemaining: sessionListeners.size,
    visibilityListenersRemaining: visibilityListeners.size,
    sentinelReleased: sentinels.map((sentinel) => ({ released: sentinel.released, releaseCalls: sentinel.releaseCalls })),
  },
  checks: { archiveRead: 'pass', factory: 'pass', diInject: 'pass', mount: 'pass', unload: 'pass' },
}, null, 2))
