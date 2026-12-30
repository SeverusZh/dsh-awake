import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const semver = require('semver') as {
  satisfies(version: string, range: string, options?: { includePrerelease?: boolean }): boolean
  minVersion(range: string): { version: string } | null
}

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  name: string
  version: string
  engines: { dsh: string; node: string }
  peerDependencies: Record<string, string>
  dsh: { compatibility: { dshReleases: Record<string, string> } }
}

const workflow = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')
const ciWorkflow = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')

describe('DSH 兼容声明与 engines.dsh', () => {
  it('engines.dsh 按宿主 includePrerelease 规则接受 0.4.0-rc.2', () => {
    expect(semver.satisfies('0.4.0-rc.2', packageJson.engines.dsh, { includePrerelease: true })).toBe(true)
  })

  it('engines.dsh 下界与实际支持的最低宿主一致', () => {
    expect(semver.minVersion(packageJson.engines.dsh)?.version).toBe('0.1.7-rc.2')
    expect(semver.satisfies('0.1.7-rc.2', packageJson.engines.dsh, { includePrerelease: true })).toBe(true)
    expect(semver.satisfies('0.1.5-rc.1', packageJson.engines.dsh, { includePrerelease: true })).toBe(false)
  })

  it('兼容矩阵包含目标版本与保留基线', () => {
    const releases = packageJson.dsh.compatibility.dshReleases
    expect(releases['0.4.0-rc.2']).toBe('compatible')
    expect(releases['0.4.0-alpha.1']).toBe('compatible')
    expect(releases['0.3.0-rc.4']).toBe('compatible')
  })

  it('React peer 范围覆盖 rc.2 宿主使用的 React 19', () => {
    expect(semver.satisfies('19.3.1', packageJson.peerDependencies.react)).toBe(true)
  })
})

describe('CI 宿主矩阵', () => {
  it('精确包含 0.4.0-rc.2 并保留原有基线', () => {
    const start = ciWorkflow.indexOf('matrix:')
    expect(start).toBeGreaterThan(-1)
    const matrix = ciWorkflow.slice(start, ciWorkflow.indexOf('steps:', start))
    const entries = matrix
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(2).trim())
    expect(entries).toEqual(['0.4.0-rc.2', '0.4.0-alpha.1', '0.3.0-rc.4'])
  })
})

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeWorkspace(version = '0.2.8-beta.0'): { dir: string; tgz: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-awake-release-test-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@seve2us/dsh-awake', version }))
  const tgz = join(dir, 'pkg.tgz')
  writeFileSync(tgz, 'fake tgz')
  return { dir, tgz }
}

function stepBlock(name: string): string {
  const marker = `      - name: ${name}\n`
  const start = workflow.indexOf(marker)
  if (start === -1) throw new Error(`step not found: ${name}`)
  const rest = workflow.slice(start + marker.length)
  const next = rest.search(/^      - /m)
  return next === -1 ? rest : rest.slice(0, next)
}

function stepRun(name: string): string {
  const lines = stepBlock(name).split('\n')
  const runIndex = lines.findIndex((line) => /^        run: \|\s*$/.test(line))
  if (runIndex === -1) throw new Error(`run block not found: ${name}`)
  const out: string[] = []
  for (let i = runIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!
    if (line.trim() === '') continue
    if (!line.startsWith('          ')) break
    out.push(line.slice(10))
  }
  return out.join('\n')
}

function stepEnv(name: string): Record<string, string> {
  const lines = stepBlock(name).split('\n')
  const envIndex = lines.findIndex((line) => line.trim() === 'env:')
  if (envIndex === -1) return {}
  const env: Record<string, string> = {}
  for (let i = envIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!
    if (line.trim().startsWith('run:')) break
    const match = /^\s*([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (match) env[match[1]!] = match[2]!.trim()
  }
  return env
}

function writeFakeBin(dir: string): string {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const npm = join(bin, 'npm')
  writeFileSync(npm, `#!/bin/bash
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "view" ]; then
  mode="\${FAKE_NPM_VIEW_MODE:-missing}"
  case "$mode" in
    present)
      printf '"%s"\\n' "\${FAKE_NPM_VERSION:-0.0.0}"
      exit 0
      ;;
    invalid)
      printf 'not json\\n'
      exit 0
      ;;
    missing)
      printf '%s\\n' 'npm error code E404' 'npm error 404 Not Found - GET https://registry.npmjs.org/@seve2us%2fdsh-awake - Not found' >&2
      exit 1
      ;;
    auth)
      printf '%s\\n' 'npm error code E401' 'npm error 401 Unauthorized - GET https://registry.npmjs.org/@seve2us%2fdsh-awake' >&2
      exit 1
      ;;
    forbidden)
      printf '%s\\n' 'npm error code E403' 'npm error 403 Forbidden - GET https://registry.npmjs.org/@seve2us%2fdsh-awake' >&2
      exit 1
      ;;
    server)
      printf '%s\\n' 'npm error code E500' 'npm error 500 Internal Server Error - GET https://registry.npmjs.org/@seve2us%2fdsh-awake' >&2
      exit 1
      ;;
    timeout)
      printf '%s\\n' 'npm error code ETIMEDOUT' 'npm error network timed out' >&2
      exit 1
      ;;
    network)
      printf '%s\\n' 'npm error code ECONNREFUSED' 'npm error network request failed' >&2
      exit 1
      ;;
    *)
      echo "unknown fake npm view mode: $mode" >&2
      exit 99
      ;;
  esac
fi
if [ "$1" = "publish" ]; then
  exit "\${FAKE_NPM_PUBLISH_EXIT:-0}"
fi
exit 0
`)
  chmodSync(npm, 0o755)
  const gh = join(bin, 'gh')
  writeFileSync(gh, `#!/bin/bash
printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  mode="\${FAKE_GH_VIEW_MODE:-missing}"
  case "$mode" in
    missing)
      printf 'release not found: %s\\n' "\${3:-}" >&2
      exit 1
      ;;
    http404)
      printf 'HTTP 404: Not Found (https://api.github.com/repos/SeverusZh/dsh-awake/releases/tags/%s)\\n' "\${3:-}" >&2
      exit 1
      ;;
    exists)
      cat "$FAKE_GH_RELEASE_JSON_FILE"
      exit 0
      ;;
    auth)
      printf '%s\\n' 'HTTP 401: Bad credentials (https://api.github.com/graphql)' >&2
      exit 1
      ;;
    server)
      printf '%s\\n' 'HTTP 500: Internal Server Error (https://api.github.com/graphql)' >&2
      exit 1
      ;;
    timeout)
      printf '%s\\n' 'dial tcp 140.82.112.6:443: i/o timeout' >&2
      exit 1
      ;;
    network)
      printf '%s\\n' 'error connecting to api.github.com' >&2
      exit 1
      ;;
    *)
      echo "unknown fake gh view mode: $mode" >&2
      exit 99
      ;;
  esac
fi
if [ "$1" = "release" ] && [ "$2" = "create" ]; then
  exit "\${FAKE_GH_CREATE_EXIT:-0}"
fi
exit 0
`)
  chmodSync(gh, 0o755)
  return bin
}

function runStep(name: string, options: { cwd: string; env: Record<string, string> }): {
  status: number | null
  stdout: string
  stderr: string
} {
  return spawnSync('bash', ['-c', stepRun(name)], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
  })
}

function readCalls(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
}

function parseOutputs(content: string): Record<string, string> {
  const outputs: Record<string, string> = {}
  for (const line of content.split('\n')) {
    if (line.length === 0) continue
    const index = line.indexOf('=')
    if (index === -1) throw new Error(`malformed output line: ${line}`)
    outputs[line.slice(0, index)] = line.slice(index + 1)
  }
  return outputs
}

function resolveEnv(templates: Record<string, string>, outputs: Record<string, string>, tgz: string): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const [key, value] of Object.entries(templates)) {
    const channelMatch = /^\$\{\{\s*steps\.channel\.outputs\.([A-Za-z0-9_]+)\s*\}\}$/.exec(value)
    if (channelMatch !== null) {
      resolved[key] = outputs[channelMatch[1]!] ?? ''
      continue
    }
    if (/^\$\{\{\s*steps\.pack\.outputs\.tgz\s*\}\}$/.test(value)) {
      resolved[key] = tgz
      continue
    }
    if (/\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/.test(value) || /\$\{\{\s*github\.token\s*\}\}/.test(value)) {
      resolved[key] = 'test-token'
      continue
    }
    resolved[key] = value
  }
  return resolved
}

function resolveChannel(version: string) {
  const { dir } = makeWorkspace(version)
  const outputsPath = join(dir, 'github-output.txt')
  const result = runStep('Determine release channel', {
    cwd: dir,
    env: { GITHUB_REF_NAME: `v${version}`, GITHUB_OUTPUT: outputsPath },
  })
  const content = existsSync(outputsPath) ? readFileSync(outputsPath, 'utf8') : ''
  return { result, content, outputs: content === '' ? {} : parseOutputs(content) }
}

interface PipelineOptions {
  version?: string
  tag?: string
  npmView?: { mode?: string; version?: string }
  ghView?: { mode?: string; release?: unknown }
  npmPublishExit?: number
  ghCreateExit?: number
}

function runPipeline(options: PipelineOptions = {}) {
  const version = options.version ?? '0.2.8-beta.0'
  const tag = options.tag ?? `v${version}`
  const { dir, tgz } = makeWorkspace(version)
  const bin = writeFakeBin(dir)
  const log = join(dir, 'calls.log')
  const outputsPath = join(dir, 'github-output.txt')
  let releaseJsonPath: string | undefined
  if (options.ghView?.mode === 'exists') {
    releaseJsonPath = join(dir, 'release.json')
    writeFileSync(releaseJsonPath, JSON.stringify(options.ghView.release))
  }
  const baseEnv: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_LOG: log,
    GITHUB_REF_NAME: tag,
    GITHUB_OUTPUT: outputsPath,
    FAKE_NPM_VIEW_MODE: options.npmView?.mode ?? 'missing',
    FAKE_GH_VIEW_MODE: options.ghView?.mode ?? 'missing',
  }
  if (options.npmView?.version !== undefined) baseEnv.FAKE_NPM_VERSION = options.npmView.version
  if (options.npmPublishExit !== undefined) baseEnv.FAKE_NPM_PUBLISH_EXIT = String(options.npmPublishExit)
  if (options.ghCreateExit !== undefined) baseEnv.FAKE_GH_CREATE_EXIT = String(options.ghCreateExit)
  if (releaseJsonPath !== undefined) baseEnv.FAKE_GH_RELEASE_JSON_FILE = releaseJsonPath

  const results: Record<string, { status: number | null; stdout: string; stderr: string }> = {}
  results.verify = runStep('Verify tag matches package version', { cwd: dir, env: baseEnv })
  let outputs: Record<string, string> = {}
  if (results.verify.status === 0) {
    results.channel = runStep('Determine release channel', { cwd: dir, env: baseEnv })
    if (results.channel.status === 0) {
      const content = existsSync(outputsPath) ? readFileSync(outputsPath, 'utf8') : ''
      outputs = content === '' ? {} : parseOutputs(content)
      const publishEnv = resolveEnv(stepEnv('Publish to npm'), outputs, tgz)
      results.publish = runStep('Publish to npm', { cwd: dir, env: { ...baseEnv, ...publishEnv } })
      if (results.publish.status === 0) {
        const releaseEnv = resolveEnv(stepEnv('Create GitHub Release'), outputs, tgz)
        results.release = runStep('Create GitHub Release', { cwd: dir, env: { ...baseEnv, ...releaseEnv } })
      }
    }
  }
  return { results, outputs, calls: readCalls(log), dir, tgz }
}

function runSingleStep(name: string, env: Record<string, string>) {
  const { dir, tgz } = makeWorkspace('0.2.8-beta.0')
  const bin = writeFakeBin(dir)
  const log = join(dir, 'calls.log')
  const result = runStep(name, {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_LOG: log,
      GITHUB_REF_NAME: 'v0.2.8-beta.0',
      TGZ: tgz,
      ...env,
    },
  })
  return { result, calls: readCalls(log), tgz }
}

describe('release.yml 通道分流与幂等保护', () => {
  it('保持 tag v* 触发且只存在既有工作流，无独立 beta 发布工作流', () => {
    expect(workflow).toMatch(/tags:\s*\[['"]v\*['"]\]/)
    expect(existsSync(join(repoRoot, '.github/workflows/beta-release.yml'))).toBe(false)
    expect(existsSync(join(repoRoot, '.github/workflows/beta.yml'))).toBe(false)
    const names = [...workflow.matchAll(/^      - name: (.+)$/gm)].map((match) => match[1])
    expect(names.indexOf('Verify tag matches package version')).toBeGreaterThan(-1)
    expect(names.indexOf('Determine release channel')).toBeGreaterThan(names.indexOf('Verify tag matches package version'))
    expect(names.indexOf('Publish to npm')).toBeGreaterThan(names.indexOf('Determine release channel'))
    expect(names.indexOf('Create GitHub Release')).toBeGreaterThan(names.indexOf('Publish to npm'))
  })

  it('只使用既有 NPM_TOKEN 与 github.token 凭据', () => {
    const secrets = [...workflow.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1])
    expect(secrets.length).toBeGreaterThan(0)
    expect(new Set(secrets)).toEqual(new Set(['NPM_TOKEN']))
    expect(workflow).toContain('${{ github.token }}')
  })

  it('通道输出绑定到下游 CHANNEL 与 PRERELEASE 环境变量', () => {
    expect(stepBlock('Determine release channel')).toContain('        id: channel\n')
    expect(stepEnv('Publish to npm').CHANNEL).toBe('${{ steps.channel.outputs.channel }}')
    expect(stepEnv('Create GitHub Release').CHANNEL).toBe('${{ steps.channel.outputs.channel }}')
    expect(stepEnv('Create GitHub Release').PRERELEASE).toBe('${{ steps.channel.outputs.prerelease }}')
  })

  it('识别正式版与 beta 预发布通道并输出 prerelease 标记', () => {
    const stable = resolveChannel('1.2.3')
    expect(stable.result.status).toBe(0)
    expect(stable.outputs.channel).toBe('latest')
    expect(stable.outputs.prerelease).toBe('false')
    expect(stable.outputs.name).toBe('@seve2us/dsh-awake')
    expect(stable.outputs.version).toBe('1.2.3')

    const beta = resolveChannel('0.2.8-beta.0')
    expect(beta.result.status).toBe(0)
    expect(beta.outputs.channel).toBe('beta')
    expect(beta.outputs.prerelease).toBe('true')
    expect(beta.outputs.version).toBe('0.2.8-beta.0')
  })

  it('通道解析严格拒绝前导零、rc 与其他非法版本格式', () => {
    const invalid = [
      '0.1.0-rc.0',
      '0.2.8-beta',
      '0.2.8-alpha.1',
      '0.2.8-beta.0.1',
      '0.2.8-beta.0+build',
      '0.2.8-beta.00',
      '00.2.8-beta.0',
      '0.2.06',
      '0.2.8-beta.01',
      ' 0.2.8-beta.0',
      'not-a-version',
    ]
    for (const version of invalid) {
      const outcome = resolveChannel(version)
      expect(outcome.result.status, version).not.toBe(0)
      expect(outcome.content, version).toBe('')
      expect(outcome.result.stderr, version).toContain(`unsupported release version ${version}; expected X.Y.Z or X.Y.Z-beta.N`)
    }
  })

  it('tag 与 package.json 版本做原始字符串全等比较', () => {
    const mismatch = runPipeline({ version: '0.2.8-beta.0', tag: 'v0.2.8-beta.1' })
    expect(mismatch.results.verify?.status).not.toBe(0)
    expect(mismatch.results.verify?.stderr).toContain('tag 0.2.8-beta.1 does not match package version 0.2.8-beta.0')
    expect(mismatch.results.channel).toBeUndefined()
    expect(mismatch.calls).toEqual([])

    for (const [version, tag] of [['0.2.8-beta.0', 'v0.2.8-beta.01'], ['0.2.6', 'v0.2.06'], ['1.2.3', 'v01.2.3']] as const) {
      const outcome = runPipeline({ version, tag })
      expect(outcome.results.verify?.status, `${version} ${tag}`).not.toBe(0)
      expect(outcome.results.verify?.stderr, `${version} ${tag}`).toContain(`does not match package version ${version}`)
      expect(outcome.calls, `${version} ${tag}`).toEqual([])
    }
  })

  it('前导零版本即使 registry 有归一化版本也在最早步骤拒绝且不触发写入', () => {
    const cases = [
      { version: '0.2.8-beta.00', registryVersion: '0.2.8-beta.0' },
      { version: '0.2.06', registryVersion: '0.2.6' },
    ]
    for (const item of cases) {
      const outcome = runPipeline({
        version: item.version,
        tag: `v${item.version}`,
        npmView: { mode: 'present', version: item.registryVersion },
      })
      expect(outcome.results.verify?.status, item.version).not.toBe(0)
      expect(outcome.results.verify?.stderr, item.version).toContain(`unsupported release version ${item.version}`)
      expect(outcome.results.channel, item.version).toBeUndefined()
      expect(outcome.calls, item.version).toEqual([])
      expect(outcome.results.verify?.stdout ?? '', item.version).not.toContain('already published')
    }
  })

  it('通道步骤独立拒绝非法版本，输出为空', () => {
    for (const version of ['0.2.8-beta.00', '0.2.06']) {
      const outcome = resolveChannel(version)
      expect(outcome.result.status, version).not.toBe(0)
      expect(outcome.result.stderr, version).toContain(`unsupported release version ${version}`)
      expect(outcome.content, version).toBe('')
    }
  })

  it('正式版完整链路走默认 latest 且不带 beta tag', () => {
    const outcome = runPipeline({ version: '1.2.3' })
    expect(outcome.results.verify?.status).toBe(0)
    expect(outcome.results.channel?.status).toBe(0)
    expect(outcome.results.publish?.status).toBe(0)
    expect(outcome.results.release?.status).toBe(0)
    expect(outcome.outputs).toMatchObject({ channel: 'latest', prerelease: 'false', name: '@seve2us/dsh-awake', version: '1.2.3' })
    expect(outcome.calls).toEqual([
      'npm view @seve2us/dsh-awake@1.2.3 version --json',
      `npm publish ${outcome.tgz} --access public`,
      'gh release view v1.2.3 --json isDraft,isPrerelease,assets',
      `gh release create v1.2.3 ${outcome.tgz} --generate-notes --title v1.2.3`,
    ])
    expect(outcome.calls[1]).not.toContain('--tag')
    expect(outcome.calls[3]).not.toContain('--prerelease')
  })

  it('beta 完整链路显式写 beta 通道并创建 prerelease', () => {
    const outcome = runPipeline({ version: '0.2.8-beta.0' })
    expect(outcome.results.verify?.status).toBe(0)
    expect(outcome.results.channel?.status).toBe(0)
    expect(outcome.results.publish?.status).toBe(0)
    expect(outcome.results.release?.status).toBe(0)
    expect(outcome.outputs).toMatchObject({ channel: 'beta', prerelease: 'true', name: '@seve2us/dsh-awake', version: '0.2.8-beta.0' })
    expect(outcome.calls).toEqual([
      'npm view @seve2us/dsh-awake@0.2.8-beta.0 version --json',
      `npm publish ${outcome.tgz} --access public --tag beta`,
      'gh release view v0.2.8-beta.0 --json isDraft,isPrerelease,assets',
      `gh release create v0.2.8-beta.0 ${outcome.tgz} --generate-notes --title v0.2.8-beta.0 --prerelease`,
    ])
    expect(outcome.calls[1]).not.toContain('latest')
  })

  it('npm 精确版本已存在时跳过 publish 但仍创建对应 Release', () => {
    for (const item of [
      { version: '0.2.8-beta.0', prerelease: true, channel: 'beta' },
      { version: '1.2.3', prerelease: false, channel: 'latest' },
    ]) {
      const outcome = runPipeline({ version: item.version, npmView: { mode: 'present', version: item.version } })
      expect(outcome.results.publish?.status, item.version).toBe(0)
      expect(outcome.results.publish?.stdout, item.version).toContain('already published; skipping')
      expect(outcome.calls, item.version).toEqual([
        `npm view @seve2us/dsh-awake@${item.version} version --json`,
        `gh release view v${item.version} --json isDraft,isPrerelease,assets`,
        `gh release create v${item.version} ${outcome.tgz} --generate-notes --title v${item.version}${item.prerelease ? ' --prerelease' : ''}`,
      ])
      expect(outcome.calls.some((call) => call.startsWith('npm publish'))).toBe(false)
    }
  })

  it('npm 与 GitHub Release 均已存在时幂等跳过且不写 latest', () => {
    for (const item of [
      { version: '0.2.8-beta.0', isPrerelease: true },
      { version: '1.2.3', isPrerelease: false },
    ]) {
      const outcome = runPipeline({
        version: item.version,
        npmView: { mode: 'present', version: item.version },
        ghView: {
          mode: 'exists',
          release: { isDraft: false, isPrerelease: item.isPrerelease, assets: [{ name: 'pkg.tgz' }] },
        },
      })
      expect(outcome.results.publish?.status, item.version).toBe(0)
      expect(outcome.results.release?.status, item.version).toBe(0)
      expect(outcome.results.publish?.stdout, item.version).toContain('already published; skipping')
      expect(outcome.results.release?.stdout, item.version).toContain('already exists; skipping')
      expect(outcome.calls, item.version).toEqual([
        `npm view @seve2us/dsh-awake@${item.version} version --json`,
        `gh release view v${item.version} --json isDraft,isPrerelease,assets`,
      ])
    }
  })

  it('npm 查询非 404 错误按 fail-closed 终止且不发布', () => {
    const failures = [
      { mode: 'auth', code: 'E401' },
      { mode: 'forbidden', code: 'E403' },
      { mode: 'server', code: 'E500' },
      { mode: 'timeout', code: 'ETIMEDOUT' },
      { mode: 'network', code: 'ECONNREFUSED' },
    ]
    for (const failure of failures) {
      const outcome = runPipeline({ version: '0.2.8-beta.0', npmView: { mode: failure.mode } })
      expect(outcome.results.publish?.status, failure.mode).not.toBe(0)
      expect(outcome.results.publish?.stderr, failure.mode).toContain('npm view failed for @seve2us/dsh-awake@0.2.8-beta.0')
      expect(outcome.results.publish?.stderr, failure.mode).toContain('refusing to publish')
      expect(outcome.results.publish?.stderr, failure.mode).toContain(failure.code)
      expect(outcome.results.publish?.stdout ?? '', failure.mode).not.toContain('already published')
      expect(outcome.results.release, failure.mode).toBeUndefined()
      expect(outcome.calls, failure.mode).toEqual(['npm view @seve2us/dsh-awake@0.2.8-beta.0 version --json'])
    }
  })

  it('npm 查询成功但返回版本与 VERSION 不等时终止', () => {
    const outcome = runPipeline({ version: '0.2.8-beta.0', npmView: { mode: 'present', version: '0.2.8-beta.1' } })
    expect(outcome.results.publish?.status).not.toBe(0)
    expect(outcome.results.publish?.stderr).toContain("npm view returned version '0.2.8-beta.1' for @seve2us/dsh-awake@0.2.8-beta.0; refusing to publish")
    expect(outcome.results.release).toBeUndefined()
    expect(outcome.calls).toEqual(['npm view @seve2us/dsh-awake@0.2.8-beta.0 version --json'])

    const invalid = runPipeline({ version: '0.2.8-beta.0', npmView: { mode: 'invalid' } })
    expect(invalid.results.publish?.status).not.toBe(0)
    expect(invalid.results.publish?.stderr).toContain('npm view returned invalid JSON for @seve2us/dsh-awake@0.2.8-beta.0')
    expect(invalid.calls).toEqual(['npm view @seve2us/dsh-awake@0.2.8-beta.0 version --json'])
  })

  it('npm publish 失败时不以零退出并跳过 Release', () => {
    const outcome = runPipeline({ version: '0.2.8-beta.0', npmPublishExit: 23 })
    expect(outcome.results.publish?.status).toBe(23)
    expect(outcome.results.release).toBeUndefined()
    expect(outcome.calls).toEqual([
      'npm view @seve2us/dsh-awake@0.2.8-beta.0 version --json',
      `npm publish ${outcome.tgz} --access public --tag beta`,
    ])
  })

  it('gh release view 404 明确缺版时创建 Release', () => {
    const outcome = runPipeline({ version: '1.2.3', ghView: { mode: 'http404' } })
    expect(outcome.results.release?.status).toBe(0)
    expect(outcome.calls[outcome.calls.length - 1]).toBe(
      `gh release create v1.2.3 ${outcome.tgz} --generate-notes --title v1.2.3`,
    )
  })

  it('gh release view 非 404 错误按 fail-closed 终止且不创建', () => {
    const failures = [
      { mode: 'auth', text: 'HTTP 401' },
      { mode: 'server', text: 'HTTP 500' },
      { mode: 'timeout', text: 'i/o timeout' },
      { mode: 'network', text: 'error connecting' },
    ]
    for (const failure of failures) {
      const outcome = runPipeline({
        version: '0.2.8-beta.0',
        npmView: { mode: 'present', version: '0.2.8-beta.0' },
        ghView: { mode: failure.mode },
      })
      expect(outcome.results.release?.status, failure.mode).not.toBe(0)
      expect(outcome.results.release?.stderr, failure.mode).toContain('gh release view failed for v0.2.8-beta.0')
      expect(outcome.results.release?.stderr, failure.mode).toContain('refusing to create release')
      expect(outcome.results.release?.stderr, failure.mode).toContain(failure.text)
      expect(outcome.results.release?.stdout ?? '', failure.mode).not.toContain('already exists')
      expect(outcome.calls.some((call) => call.startsWith('gh release create')), failure.mode).toBe(false)
      expect(outcome.calls, failure.mode).toEqual([
        'npm view @seve2us/dsh-awake@0.2.8-beta.0 version --json',
        'gh release view v0.2.8-beta.0 --json isDraft,isPrerelease,assets',
      ])
    }
  })

  it('已存在草稿、prerelease 标记不符或缺少附件时明确拒绝跳过', () => {
    const base = { npmView: { mode: 'present', version: '0.2.8-beta.0' } } as const
    const draft = runPipeline({
      ...base,
      version: '0.2.8-beta.0',
      ghView: { mode: 'exists', release: { isDraft: true, isPrerelease: true, assets: [{ name: 'pkg.tgz' }] } },
    })
    expect(draft.results.release?.status).not.toBe(0)
    expect(draft.results.release?.stderr).toContain('release v0.2.8-beta.0 is a draft; refusing to skip')
    expect(draft.results.release?.stdout ?? '').not.toContain('already exists')
    expect(draft.calls.some((call) => call.startsWith('gh release create'))).toBe(false)

    const wrongBeta = runPipeline({
      ...base,
      version: '0.2.8-beta.0',
      ghView: { mode: 'exists', release: { isDraft: false, isPrerelease: false, assets: [{ name: 'pkg.tgz' }] } },
    })
    expect(wrongBeta.results.release?.status).not.toBe(0)
    expect(wrongBeta.results.release?.stderr).toContain('release v0.2.8-beta.0 prerelease=false does not match expected true; refusing to skip')

    const wrongStable = runPipeline({
      version: '1.2.3',
      npmView: { mode: 'present', version: '1.2.3' },
      ghView: { mode: 'exists', release: { isDraft: false, isPrerelease: true, assets: [{ name: 'pkg.tgz' }] } },
    })
    expect(wrongStable.results.release?.status).not.toBe(0)
    expect(wrongStable.results.release?.stderr).toContain('release v1.2.3 prerelease=true does not match expected false; refusing to skip')

    const missingAsset = runPipeline({
      ...base,
      version: '0.2.8-beta.0',
      ghView: { mode: 'exists', release: { isDraft: false, isPrerelease: true, assets: [{ name: 'other.tgz' }] } },
    })
    expect(missingAsset.results.release?.status).not.toBe(0)
    expect(missingAsset.results.release?.stderr).toContain('release v0.2.8-beta.0 missing expected asset pkg.tgz; refusing to skip')
    expect(missingAsset.calls.some((call) => call.startsWith('gh release create'))).toBe(false)
  })

  it('gh release create 失败时传播退出码', () => {
    const outcome = runPipeline({ version: '0.2.8-beta.0', ghCreateExit: 17 })
    expect(outcome.results.release?.status).toBe(17)
    expect(outcome.calls[outcome.calls.length - 1]).toContain('gh release create v0.2.8-beta.0')
  })

  it('未知、空或缺失 CHANNEL 在下游步骤 fail-closed', () => {
    for (const channel of ['', 'other', 'Latest', 'BETA']) {
      const publish = runSingleStep('Publish to npm', {
        CHANNEL: channel,
        NAME: '@seve2us/dsh-awake',
        VERSION: '0.2.8-beta.0',
        NODE_AUTH_TOKEN: 'test-token',
      })
      expect(publish.result.status, `publish:${channel}`).not.toBe(0)
      expect(publish.result.stderr, `publish:${channel}`).toContain(`unsupported release channel: '${channel}'`)
      expect(publish.calls, `publish:${channel}`).toEqual([])

      const release = runSingleStep('Create GitHub Release', {
        CHANNEL: channel,
        PRERELEASE: 'false',
        GH_TOKEN: 'test-token',
      })
      expect(release.result.status, `release:${channel}`).not.toBe(0)
      expect(release.result.stderr, `release:${channel}`).toContain(`unsupported release channel: '${channel}'`)
      expect(release.calls, `release:${channel}`).toEqual([])
    }
    const missingPublish = runSingleStep('Publish to npm', {
      NAME: '@seve2us/dsh-awake',
      VERSION: '0.2.8-beta.0',
      NODE_AUTH_TOKEN: 'test-token',
    })
    expect(missingPublish.result.status).not.toBe(0)
    expect(missingPublish.result.stderr).toContain("unsupported release channel: ''")
    expect(missingPublish.calls).toEqual([])

    const missingRelease = runSingleStep('Create GitHub Release', { PRERELEASE: 'false', GH_TOKEN: 'test-token' })
    expect(missingRelease.result.status).not.toBe(0)
    expect(missingRelease.result.stderr).toContain("unsupported release channel: ''")
    expect(missingRelease.calls).toEqual([])
  })

  it('CHANNEL 与 PRERELEASE 不一致时 Release 步骤 fail-closed', () => {
    for (const item of [
      { channel: 'beta', prerelease: 'false', message: "release channel beta requires prerelease=true, got 'false'" },
      { channel: 'beta', prerelease: '', message: "release channel beta requires prerelease=true, got ''" },
      { channel: 'latest', prerelease: 'true', message: "release channel latest requires prerelease=false, got 'true'" },
    ]) {
      const outcome = runSingleStep('Create GitHub Release', {
        CHANNEL: item.channel,
        PRERELEASE: item.prerelease,
        GH_TOKEN: 'test-token',
      })
      expect(outcome.result.status, `${item.channel}/${item.prerelease}`).not.toBe(0)
      expect(outcome.result.stderr, `${item.channel}/${item.prerelease}`).toContain(item.message)
      expect(outcome.calls, `${item.channel}/${item.prerelease}`).toEqual([])
    }
  })
})
