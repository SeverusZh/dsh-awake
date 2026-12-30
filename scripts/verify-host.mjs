/**
 * 在隔离目录中安装真实 @deepseek-ai/dsh 宿主，装入仓库打包产物，
 * 验证加载、数据面、配置写入、热卸载与包卸载清理。
 *
 * 用法：node scripts/verify-host.mjs --dsh-version 0.4.0-alpha.1 \
 *   [--host-dir <已安装宿主的目录>] [--work-dir <取证目录>] [--tgz <tgz>]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

function argValue(name) {
  const index = args.indexOf(name)
  if (index === -1) return undefined
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${name}`)
  return value
}

const dshVersion = argValue('--dsh-version')
if (dshVersion === undefined) throw new Error('--dsh-version is required')
const requestedHostDir = argValue('--host-dir')
const requestedWorkDir = argValue('--work-dir')
const requestedTgz = argValue('--tgz')
const workDir = requestedWorkDir === undefined
  ? mkdtempSync(join(os.tmpdir(), 'dsh-awake-verify-'))
  : resolve(requestedWorkDir)
if (requestedWorkDir !== undefined && existsSync(workDir)) {
  if (!statSync(workDir).isDirectory()) throw new Error(`--work-dir is not a directory: ${workDir}`)
  if (readdirSync(workDir).length > 0) throw new Error(`--work-dir must be new or empty (refusing non-empty directory): ${workDir}`)
}
mkdirSync(workDir, { recursive: true })
const logsDir = join(workDir, 'logs')
mkdirSync(logsDir, { recursive: true })

const paths = {
  home: join(workDir, 'home'),
  dshHome: join(workDir, 'dsh-home'),
  xdgConfig: join(workDir, 'xdg-config'),
  xdgData: join(workDir, 'xdg-data'),
  tmp: join(workDir, 'tmp'),
  npmCache: join(workDir, 'npm-cache'),
  npmHome: join(workDir, 'npm-home'),
  nativeCache: join(workDir, 'native-cache'),
  pkg: join(workDir, 'pkg'),
}
for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true })
const npmrc = join(paths.npmHome, '.npmrc')
writeFileSync(npmrc, '')

const baseEnv = {
  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  HOME: paths.home,
  DSH_HOME: paths.dshHome,
  XDG_CONFIG_HOME: paths.xdgConfig,
  XDG_DATA_HOME: paths.xdgData,
  TMPDIR: paths.tmp,
  npm_config_cache: paths.npmCache,
  npm_config_userconfig: npmrc,
  NARB_NATIVE_CACHE_DIR: paths.nativeCache,
  CI: 'true',
  NO_UPDATE_NOTIFIER: '1',
  npm_config_fund: 'false',
  npm_config_audit: 'false',
  npm_config_update_notifier: 'false',
}

let serverChild = null
const summary = {
  startedAt: new Date().toISOString(),
  dshVersion,
  checks: {},
  logs: {},
  ports: [],
  report: { package: {}, route: {}, runtimeCleanup: {}, userConfig: {} },
}
const reportedWarnings = new Set()

function redact(text) {
  return text
    .replace(/token=[A-Za-z0-9_~.-]+/g, 'token=<redacted>')
    .replace(/(cookie:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/(set-cookie:\s*)[^\r\n]+/gi, '$1<redacted>')
}

function tail(text, lines = 30) {
  return redact(text).split(/\r?\n/).slice(-lines).join('\n')
}

function writeLog(name, text) {
  const path = join(logsDir, name)
  writeFileSync(path, redact(text), 'utf8')
  if (name !== 'summary.json') summary.logs[name] = path
}

function run(command, commandArgs, opts = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: opts.cwd ?? repoRoot,
    env: opts.env ?? baseEnv,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 180_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  if (opts.logFile !== undefined) writeLog(opts.logFile, `${result.stdout ?? ''}${result.stderr ?? ''}`)
  if (opts.allowFailure !== true && result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} failed (${result.status})\n${tail(`${result.stdout ?? ''}${result.stderr ?? ''}`)}`)
  }
  return result
}

function runDsh(hostDir, dshArgs, opts = {}) {
  const bin = join(hostDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  return run(process.execPath, [bin, ...dshArgs], { ...opts, cwd: hostDir })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const tryPort = (port) => {
      if (port > 21379) {
        rejectPort(new Error('no free loopback port in 21300-21379'))
        return
      }
      const probe = net.createServer()
      probe.once('error', () => tryPort(port + 1))
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolvePort(port))
      })
    }
    tryPort(21300)
  })
}

function waitForPort(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolveWait, rejectWait) => {
    const attempt = () => {
      const socket = net.connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        resolveWait()
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() > deadline) rejectWait(new Error(`port ${port} did not open`))
        else setTimeout(attempt, 150)
      })
    }
    attempt()
  })
}

async function startWeb(hostDir, label) {
  const port = await freePort()
  assert(port >= 21300 && port <= 21379, `port ${port} outside 21300-21379`)
  summary.ports.push({ label, port })
  const bin = join(hostDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const chunks = []
  const child = spawn(process.execPath, [bin, 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: hostDir,
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverChild = child
  child.stdout.on('data', (chunk) => chunks.push(String(chunk)))
  child.stderr.on('data', (chunk) => chunks.push(String(chunk)))
  const deadline = Date.now() + 30_000
  let token
  while (Date.now() < deadline) {
    const text = chunks.join('')
    const match = text.match(new RegExp(`http://127\\.0\\.0\\.1:${port}/\\?token=([A-Za-z0-9_~.-]+)`))
    if (match !== null) {
      token = match[1]
      break
    }
    if (child.exitCode !== null) {
      writeLog(`${label}.log`, chunks.join(''))
      throw new Error(`dsh web exited early (${child.exitCode})\n${tail(chunks.join(''))}`)
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 150))
  }
  if (token === undefined) {
    child.kill('SIGTERM')
    writeLog(`${label}.log`, chunks.join(''))
    throw new Error(`web launch token not found\n${tail(chunks.join(''))}`)
  }
  await waitForPort(port)
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    token,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const stopDeadline = Date.now() + 5000
        while (child.exitCode === null && child.signalCode === null && Date.now() < stopDeadline) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 100))
        }
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      serverChild = null
      writeLog(`${label}.log`, chunks.join(''))
    },
  }
}

async function login(base, token) {
  const response = await fetch(`${base}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
  assert(response.status === 303, `login expected 303, got ${response.status}`)
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''].filter(Boolean)
  const cookie = cookies.map((value) => value.split(';')[0]).filter(Boolean).join('; ')
  assert(cookie !== '', 'login did not set a cookie')
  return cookie
}

async function rpc(base, cookie, method, payload = {}) {
  const response = await fetch(`${base}/api/dsh-awake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ method, payload }),
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = undefined
  }
  return { status: response.status, body, text }
}

async function waitUntil(check, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await check()
    if (last.ok) return last
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs))
  }
  return last
}

function readArchiveFile(archive, member) {
  const result = spawnSync('tar', ['-xOzf', archive, `package/${member}`], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`tar extract package/${member} failed: ${result.stderr}`)
  return result.stdout
}

function fileIdentity(path) {
  const stat = statSync(path)
  return { path: resolve(path), size: stat.size, inode: stat.ino, device: stat.dev, mtimeMs: stat.mtimeMs }
}

function sameFileIdentity(a, b) {
  return a.path === b.path && a.size === b.size && a.inode === b.inode && a.device === b.device && a.mtimeMs === b.mtimeMs
}

function collectWarnings() {
  const warnings = []
  for (const [name, path] of Object.entries(summary.logs)) {
    if (!name.endsWith('.log')) continue
    const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      if (!/\b(warn|warning|error|incompatible|failed|deprecated)\b/i.test(line)) continue
      const clean = redact(line).trim()
      const key = `${name}:${clean}`
      if (reportedWarnings.has(key)) continue
      reportedWarnings.add(key)
      warnings.push({ log: name, line: clean })
    }
  }
  summary.warnings = warnings.slice(0, 50)
}

try {
  const hostDir = requestedHostDir === undefined ? join(workDir, 'host') : resolve(requestedHostDir)
  summary.hostDir = hostDir
  summary.workDir = workDir

  if (requestedHostDir === undefined) {
    mkdirSync(hostDir, { recursive: true })
    const hostManifest = { name: 'dsh-awake-host-verify', private: true, version: '1.0.0' }
    // alpha.1 的 dsh-hmr 注入旧服务名 timer，但其 ~1.3.2-alpha.3 依赖现解析到改名为 std:timer 的 alpha.4。
    const compatPins = dshVersion === '0.4.0-alpha.1'
      ? { '@deepseek-ai/cordis-plugin-timer': '1.3.2-alpha.3' }
      : {}
    if (Object.keys(compatPins).length > 0) {
      hostManifest.overrides = compatPins
      summary.compatPins = compatPins
      for (const [pkg, version] of Object.entries(compatPins)) {
        console.error(`compat pin: ${pkg}@${version} for upstream ${dshVersion} dsh-hmr`)
      }
    }
    writeFileSync(join(hostDir, 'package.json'), JSON.stringify(hostManifest, null, 2))
    run('npm', ['install', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${dshVersion}`], {
      cwd: hostDir,
      timeoutMs: 900_000,
      logFile: 'install-host.log',
    })
    for (const [pkg, version] of Object.entries(compatPins)) {
      const pinnedManifestPath = join(hostDir, 'node_modules', ...pkg.split('/'), 'package.json')
      assert(existsSync(pinnedManifestPath), `pinned host dependency missing: ${pkg}`)
      const pinnedVersion = JSON.parse(readFileSync(pinnedManifestPath, 'utf8')).version
      assert(pinnedVersion === version, `pinned host dependency ${pkg} version ${pinnedVersion} != ${version}`)
    }
  }

  const hostManifestPath = join(hostDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const hostIdentityBefore = fileIdentity(hostManifestPath)
  const hostManifest = JSON.parse(readFileSync(hostManifestPath, 'utf8'))
  assert(hostManifest.version === dshVersion, `host version ${hostManifest.version} != requested ${dshVersion}`)
  summary.hostVersion = hostManifest.version
  summary.host = {
    path: hostDir,
    version: hostManifest.version,
    manifestIdentityBefore: hostIdentityBefore,
  }

  const tgz = requestedTgz === undefined
    ? (() => {
      const packed = run('npm', ['pack', '--json', '--pack-destination', paths.pkg], { cwd: repoRoot, logFile: 'pack.log' })
      const parsed = JSON.parse(packed.stdout)
      const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
      return join(paths.pkg, entry.filename)
    })()
    : resolve(requestedTgz)
  assert(existsSync(tgz), `tgz not found: ${tgz}`)
  const tgzIdentityBefore = fileIdentity(tgz)
  const archiveManifest = JSON.parse(readArchiveFile(tgz, 'package.json'))
  assert(typeof archiveManifest.name === 'string' && typeof archiveManifest.version === 'string', 'archive package.json missing identity')
  const pluginVersion = archiveManifest.version
  const pluginName = archiveManifest.name
  summary.pluginName = pluginName
  summary.pluginVersion = pluginVersion
  summary.tgz = tgz
  summary.packageIdentityBefore = { ...tgzIdentityBefore, name: pluginName, version: pluginVersion }
  summary.report.package = {
    archive: summary.packageIdentityBefore,
    manifest: { name: pluginName, version: pluginVersion },
  }

  runDsh(hostDir, ['--profile', 'web', '--dump-config'], { logFile: 'dump-init.log' })
  runDsh(hostDir, ['plugin', '--profile', 'web', 'add', tgz], { logFile: 'plugin-add.log' })

  const dumpAdded = runDsh(hostDir, ['--profile', 'web', '--dump-config'], { logFile: 'dump-added.log' }).stdout
  assert(dumpAdded.includes('id: dsh-awake'), 'plugin row missing after add')
  assert(dumpAdded.includes(pluginName), 'plugin package name missing after add')
  summary.checks.installAndDump = 'pass'

  let userPatchBefore
  const web = await startWeb(hostDir, 'web-loaded')
  try {
    const unauth = await fetch(`${web.base}/api/dsh-awake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'awake.status', payload: {} }),
    })
    assert(unauth.status === 401, `unauthenticated route expected 401, got ${unauth.status}`)
    summary.report.route.unauthenticated = unauth.status

    const loginResponse = await fetch(`${web.base}/?token=${encodeURIComponent(web.token)}`, { redirect: 'manual' })
    assert(loginResponse.status === 303, `login expected 303, got ${loginResponse.status}`)
    const cookies = typeof loginResponse.headers.getSetCookie === 'function'
      ? loginResponse.headers.getSetCookie()
      : [loginResponse.headers.get('set-cookie') ?? ''].filter(Boolean)
    const cookie = cookies.map((value) => value.split(';')[0]).filter(Boolean).join('; ')
    assert(cookie !== '', 'login did not set a cookie')
    summary.report.route.login = loginResponse.status
    const status = await rpc(web.base, cookie, 'awake.status')
    assert(status.status === 200 && status.body?.ok === true, `awake.status failed: ${status.status} ${status.text.slice(0, 200)}`)
    assert(status.body.value.platform !== undefined, 'awake.status missing platform')
    assert(status.body.value.version.current === pluginVersion, `current version ${status.body.value.version.current} != ${pluginVersion}`)
    summary.report.route.status = status.status
    summary.report.route.statusVersion = status.body.value.version.current
    summary.checks.routeAndStatus = 'pass'

    const indexResponse = await fetch(`${web.base}/`, { headers: { cookie } })
    assert(indexResponse.status === 200, `index expected 200, got ${indexResponse.status}`)
    const html = await indexResponse.text()
    const marker = 'globalThis["__DSH_BOOT__"] = '
    const start = html.indexOf(marker)
    assert(start >= 0, 'boot graph marker missing from index')
    let raw = html.slice(start + marker.length, html.indexOf('</script>', start)).trim()
    if (raw.endsWith(';')) raw = raw.slice(0, -1)
    const boot = JSON.parse(raw)
    const row = (boot.entries ?? []).find((entry) => entry.id === pluginName)
    assert(row !== undefined, 'plugin client entry missing from boot graph')
    assert(typeof row.config?.mode === 'string', 'plugin row config missing in boot graph')
    const bundleResponse = await fetch(`${web.base}/${row.url}`, { headers: { cookie } })
    assert(bundleResponse.status === 200, `client bundle expected 200, got ${bundleResponse.status}`)
    const bundle = await bundleResponse.text()
    assert(bundle.includes('__ModuleLoader__.load') && bundle.includes(pluginName), 'client bundle registration malformed')
    summary.checks.clientBootGraphAndBundle = 'pass'
    summary.report.runtimeCleanup.bootEntry = row.id
    summary.report.runtimeCleanup.clientBundleStatus = bundleResponse.status

    const selectedOff = await rpc(web.base, cookie, 'awake.select', { mode: 'off', config: {} })
    assert(selectedOff.status === 200 && selectedOff.body?.ok === true, `awake.select off failed: ${selectedOff.text.slice(0, 200)}`)
    assert(selectedOff.body.value.status.selected === null, 'awake.select off did not update status')
    assert(selectedOff.body.value.test === null, 'awake.select off should not run a power smoke test')
    const patchPath = join(paths.dshHome, 'profiles', 'web', 'cordis.patch.yml')
    const patchBefore = readFileSync(patchPath, 'utf8')
    userPatchBefore = patchBefore
    assert(patchBefore.includes('id: dsh-awake') && /mode:\s*off/.test(patchBefore), 'configEditor did not persist mode off')
    summary.checks.configEditorWrite = 'pass'
    summary.report.userConfig.patchPath = patchPath
    summary.report.userConfig.containsModeOff = /mode:\s*off/.test(patchBefore)

    writeFileSync(patchPath, `${patchBefore}${patchBefore.endsWith('\n') ? '' : '\n'}- id: dsh-awake\n  disabled: true\n`)
    const disabled = await waitUntil(async () => {
      const response = await rpc(web.base, cookie, 'awake.status')
      return { ok: response.status === 404, status: response.status }
    }, 20_000)
    assert(disabled?.ok === true, `hot disable did not unregister route (last ${disabled?.status})`)
    summary.report.route.hotDisabled = disabled.status
    writeFileSync(patchPath, patchBefore)
    const restored = await waitUntil(async () => {
      const response = await rpc(web.base, cookie, 'awake.status')
      return { ok: response.status === 200 && response.body?.ok === true, status: response.status }
    }, 20_000)
    assert(restored?.ok === true, `hot re-enable did not restore route (last ${restored?.status})`)
    summary.report.route.hotRestored = restored.status
    const patchAfterRestore = readFileSync(patchPath, 'utf8')
    assert(patchAfterRestore === patchBefore, 'user config patch changed during hot disable/restore')
    summary.report.userConfig.preservedAfterHotReload = true
    summary.checks.hotUnloadCleanup = 'pass'
  } finally {
    await web.stop()
  }

  runDsh(hostDir, ['plugin', '--profile', 'web', 'remove', pluginName], { logFile: 'plugin-remove.log' })
  const profileDir = join(paths.dshHome, 'profiles', 'web')
  const profileManifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  assert(profileManifest.dependencies?.[pluginName] === undefined, 'plugin still in profile dependencies after remove')
  assert(!(profileManifest.dsh?.profile?.bundles ?? []).includes(pluginName), 'plugin still in profile bundles after remove')
  assert(!existsSync(join(profileDir, 'node_modules', ...pluginName.split('/'))), 'plugin files still installed after remove')
  const dumpRemoved = runDsh(hostDir, ['--profile', 'web', '--dump-config'], { logFile: 'dump-removed.log' }).stdout
  assert(!dumpRemoved.includes('id: dsh-awake'), 'plugin row still present after remove')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const patchAfterRemove = readFileSync(patchPath, 'utf8')
  assert(patchAfterRemove === userPatchBefore, 'user config patch not preserved after uninstall')
  summary.report.userConfig.preservedAfterRemove = true
  summary.report.userConfig.existsAfterRemove = existsSync(patchPath)
  summary.checks.uninstallDump = 'pass'

  const webAfter = await startWeb(hostDir, 'web-after-remove')
  try {
    const cookie = await login(webAfter.base, webAfter.token)
    const missing = await rpc(webAfter.base, cookie, 'awake.status')
    assert(missing.status === 404, `after remove route expected 404, got ${missing.status}`)
    summary.report.route.afterRemove = missing.status
    const indexResponse = await fetch(`${webAfter.base}/`, { headers: { cookie } })
    assert(indexResponse.status === 200, `index after remove expected 200, got ${indexResponse.status}`)
    const html = await indexResponse.text()
    const marker = 'globalThis["__DSH_BOOT__"] = '
    const start = html.indexOf(marker)
    let raw = html.slice(start + marker.length, html.indexOf('</script>', start)).trim()
    if (raw.endsWith(';')) raw = raw.slice(0, -1)
    const boot = JSON.parse(raw)
    assert(!(boot.entries ?? []).some((entry) => entry.id === pluginName), 'removed plugin still in boot graph')
    summary.report.runtimeCleanup.restartBootGraphClean = true
    summary.checks.uninstallRuntime = 'pass'
  } finally {
    await webAfter.stop()
  }

  summary.report.runtimeCleanup.hotUnloadRouteRemoved = summary.report.route.hotDisabled === 404
  summary.report.runtimeCleanup.hotRestoreRouteRestored = summary.report.route.hotRestored === 200
  summary.report.runtimeCleanup.profileDependencyRemoved = true
  summary.report.runtimeCleanup.profileBundleRemoved = true
  summary.report.runtimeCleanup.packageFilesRemoved = true
  summary.report.runtimeCleanup.dumpRowRemoved = true
  summary.report.runtimeCleanup.restartRouteRemoved = summary.report.route.afterRemove === 404
  const hostIdentityAfter = fileIdentity(hostManifestPath)
  assert(sameFileIdentity(hostIdentityBefore, hostIdentityAfter), 'host install manifest changed during verification')
  summary.host.readOnly = true
  const tgzIdentityAfter = fileIdentity(tgz)
  assert(sameFileIdentity(tgzIdentityBefore, tgzIdentityAfter), 'archive identity changed during verification')
  summary.packageIdentityAfter = { ...tgzIdentityAfter, name: pluginName, version: pluginVersion }
  summary.packageUnchanged = true
  collectWarnings()
  summary.finishedAt = new Date().toISOString()
  summary.ok = true
  writeLog('summary.json', `${JSON.stringify(summary, null, 2)}\n`)
  console.log(JSON.stringify({
    ok: true,
    dshVersion: summary.hostVersion,
    pluginName,
    pluginVersion,
    workDir,
    ports: summary.ports,
    checks: summary.checks,
    report: summary.report,
    warnings: summary.warnings,
    logs: logsDir,
  }, null, 2))
} catch (error) {
  summary.ok = false
  summary.error = redact(error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error))
  writeLog('summary.json', `${JSON.stringify(summary, null, 2)}\n`)
  console.error(redact(error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
} finally {
  if (serverChild !== null && serverChild.exitCode === null && serverChild.signalCode === null) {
    serverChild.kill('SIGKILL')
  }
  if (requestedWorkDir === undefined && summary.ok === true) {
    rmSync(workDir, { recursive: true, force: true })
  }
}
