/**
 * 打包并检查 npm 包内容白名单、必需产物与敏感文件名。
 * 用法：node scripts/verify-package.mjs [--tgz <已有 tgz>]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const tgzIndex = args.indexOf('--tgz')
const existingTgz = tgzIndex === -1 ? undefined : args[tgzIndex + 1]
if (tgzIndex !== -1 && (existingTgz === undefined || existingTgz.startsWith('--'))) {
  throw new Error('missing value for --tgz')
}

const tempDir = existingTgz === undefined ? mkdtempSync(join(os.tmpdir(), 'dsh-awake-pack-')) : undefined
try {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  let tgz = existingTgz === undefined ? undefined : resolve(existingTgz)
  let packed
  if (tgz === undefined) {
    const result = spawnSync('npm', ['pack', '--json', '--pack-destination', tempDir], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) throw new Error(`npm pack failed: ${result.stderr}`)
    const parsed = JSON.parse(result.stdout)
    packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
    tgz = join(tempDir, packed.filename)
  }
  if (!existsSync(tgz)) throw new Error(`tgz not found: ${tgz}`)

  const listResult = spawnSync('tar', ['-tzf', tgz], { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
  if (listResult.error !== undefined) throw listResult.error
  if (listResult.status !== 0) throw new Error(`tar failed: ${listResult.stderr}`)
  const entries = listResult.stdout.split(/\r?\n/).filter(Boolean)
  const files = entries.filter((entry) => !entry.endsWith('/')).map((entry) => entry.replace(/^package\//, ''))
  const allowedTop = new Set(['package.json', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE'])
  const forbidden = files.filter((file) => !(file.startsWith('lib/') || allowedTop.has(file)))
  if (forbidden.length > 0) throw new Error(`unexpected package entries: ${forbidden.join(', ')}`)

  const required = [
    'package.json',
    'cordis.patch.yml',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
    'lib/index.js',
    'lib/client.js',
    'lib/types/index.d.ts',
    'lib/types/client/index.d.ts',
  ]
  const missing = required.filter((file) => !files.includes(file))
  if (missing.length > 0) throw new Error(`missing required package entries: ${missing.join(', ')}`)

  const sensitivePattern = /(^|\/)(\.env(\.|$)|\.npmrc|\.git|id_rsa|\.ssh|\.aws|credentials?|secrets?|.*\.(pem|key|p12|pfx|jks))(\/|$)/i
  const sensitive = files.filter((file) => sensitivePattern.test(file))
  if (sensitive.length > 0) throw new Error(`sensitive-looking package entries: ${sensitive.join(', ')}`)

  const readArchiveFile = (member) => {
    const result = spawnSync('tar', ['-xOzf', tgz, `package/${member}`], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) throw new Error(`tar extract package/${member} failed: ${result.stderr}`)
    return result.stdout
  }
  const packageJson = JSON.parse(readArchiveFile('package.json'))
  if (packageJson.name !== manifest.name || packageJson.version !== manifest.version) {
    throw new Error(`packed identity ${packageJson.name}@${packageJson.version} != repo ${manifest.name}@${manifest.version}`)
  }
  if (!packageJson.files?.includes('lib')) throw new Error('package.json files missing lib')

  const client = readArchiveFile('lib/client.js')
  const host = readArchiveFile('lib/index.js')
  const clientRequires = [...new Set([...client.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]))]
  const unexpectedRequires = clientRequires.filter((name) => !['react', 'react/jsx-runtime', 'react/jsx-dev-runtime'].includes(name))
  if (unexpectedRequires.length > 0) throw new Error(`unexpected client externals: ${unexpectedRequires.join(', ')}`)
  if (!client.includes('__ModuleLoader__.load') || !client.includes(packageJson.name)) throw new Error('client bundle registration malformed')
  if (/from "(?!node:)/.test(host)) throw new Error('host bundle imports non-builtin module')
  if (/require\("react/.test(client) === false) throw new Error('client bundle lost React external')

  console.log(JSON.stringify({
    ok: true,
    name: manifest.name,
    version: manifest.version,
    tgz,
    entries: files.length,
    packedSize: packed?.size,
    unpackedSize: packed?.unpackedSize,
    clientRequires,
    checks: { whitelist: 'pass', requiredFiles: 'pass', noSensitiveNames: 'pass', bundleShape: 'pass' },
  }, null, 2))
} finally {
  if (tempDir !== undefined) rmSync(tempDir, { recursive: true, force: true })
}
