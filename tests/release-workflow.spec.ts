import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import semver from 'semver'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  name: string
  version: string
  engines: { dsh: string; node: string }
  peerDependencies: Record<string, string>
  dsh: { compatibility: { dshReleases: Record<string, string> } }
}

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
  it('包含 0.4.0-rc.2 并保留原有基线', () => {
    const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    const start = ci.indexOf('matrix:')
    expect(start).toBeGreaterThan(-1)
    const matrix = ci.slice(start, ci.indexOf('steps:', start))
    expect(matrix).toContain('- 0.4.0-rc.2')
    expect(matrix).toContain('- 0.4.0-alpha.1')
    expect(matrix).toContain('- 0.3.0-rc.4')
  })
})

const workflow = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')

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

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeWorkspace(version = '0.2.8-beta.0'): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-awake-release-test-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@seve2us/dsh-awake', version }))
  return dir
}

function writeFakeBin(dir: string): string {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const npm = join(bin, 'npm')
  writeFileSync(npm, `#!/bin/bash
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "view" ]; then
  if [ "\${FAKE_NPM_EXISTS:-0}" = "1" ]; then
    printf '%s\\n' "\${FAKE_VERSION:-0.0.0}"
    exit 0
  fi
  exit 1
fi
exit 0
`)
  chmodSync(npm, 0o755)
  const gh = join(bin, 'gh')
  writeFileSync(gh, `#!/bin/bash
printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  if [ "\${FAKE_GH_EXISTS:-0}" = "1" ]; then exit 0; fi
  exit 1
fi
exit 0
`)
  chmodSync(gh, 0o755)
  return bin
}

function runShell(script: string, options: { cwd: string; pathPrefix?: string; env?: Record<string, string> }) {
  return spawnSync('bash', ['-c', script], {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...options.env,
      PATH: `${options.pathPrefix === undefined ? '' : `${options.pathPrefix}:`}${process.env.PATH ?? ''}`,
    },
    encoding: 'utf8',
  })
}

function resolveChannel(version: string) {
  const dir = makeWorkspace(version)
  const outputPath = join(dir, 'github-output.txt')
  const result = runShell(stepRun('Determine release channel'), {
    cwd: dir,
    env: { GITHUB_REF_NAME: `v${version}`, GITHUB_OUTPUT: outputPath },
  })
  const content = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : ''
  const outputs = Object.fromEntries(
    content.split('\n').filter((line) => line.length > 0).map((line) => line.split('=') as [string, string]),
  )
  return { result, content, outputs }
}

function runPublish(options: { channel: string; version: string; npmExists?: boolean }) {
  const dir = makeWorkspace()
  const bin = writeFakeBin(dir)
  const log = join(dir, 'calls.log')
  const result = runShell(stepRun('Publish to npm'), {
    cwd: dir,
    pathPrefix: bin,
    env: {
      FAKE_LOG: log,
      FAKE_NPM_EXISTS: options.npmExists === true ? '1' : '0',
      FAKE_VERSION: options.version,
      CHANNEL: options.channel,
      NAME: '@seve2us/dsh-awake',
      VERSION: options.version,
      TGZ: '/tmp/pkg.tgz',
      NODE_AUTH_TOKEN: 'test-token',
    },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  return { result, calls }
}

function runRelease(options: { channel: string; version: string; ghExists?: boolean }) {
  const dir = makeWorkspace()
  const bin = writeFakeBin(dir)
  const log = join(dir, 'calls.log')
  const result = runShell(stepRun('Create GitHub Release'), {
    cwd: dir,
    pathPrefix: bin,
    env: {
      FAKE_LOG: log,
      FAKE_GH_EXISTS: options.ghExists === true ? '1' : '0',
      CHANNEL: options.channel,
      GITHUB_REF_NAME: `v${options.version}`,
      TGZ: '/tmp/pkg.tgz',
      GH_TOKEN: 'test-token',
    },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  return { result, calls }
}

describe('release.yml 通道分流与幂等保护', () => {
  it('保持 tag v* 触发且只存在既有工作流，无独立 beta 发布工作流', () => {
    expect(workflow).toMatch(/tags:\s*\[['"]v\*['"]\]/)
    const entries = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    expect(entries.length).toBeGreaterThan(0)
    expect(existsSync(join(repoRoot, '.github/workflows/beta-release.yml'))).toBe(false)
    expect(existsSync(join(repoRoot, '.github/workflows/beta.yml'))).toBe(false)
  })

  it('先校验 tag 与 package.json 版本一致，再进行通道分流', () => {
    const verify = workflow.indexOf('- name: Verify tag matches package version')
    const channel = workflow.indexOf('- name: Determine release channel')
    const publish = workflow.indexOf('- name: Publish to npm')
    const release = workflow.indexOf('- name: Create GitHub Release')
    expect(verify).toBeGreaterThan(-1)
    expect(channel).toBeGreaterThan(verify)
    expect(publish).toBeGreaterThan(channel)
    expect(release).toBeGreaterThan(publish)
  })

  it('只使用既有 NPM_TOKEN 与 github.token 凭据', () => {
    const secrets = [...workflow.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1])
    expect(secrets.length).toBeGreaterThan(0)
    expect(new Set(secrets)).toEqual(new Set(['NPM_TOKEN']))
    expect(workflow).toContain('${{ github.token }}')
  })

  it('tag 与 package.json 版本不匹配时失败', () => {
    const dir = makeWorkspace()
    const result = runShell(stepRun('Verify tag matches package version'), {
      cwd: dir,
      env: { GITHUB_REF_NAME: 'v0.2.8-beta.1' },
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('does not match package version')
  })

  it('识别正式版与 beta 预发布通道', () => {
    const stable = resolveChannel('1.2.3')
    expect(stable.result.status).toBe(0)
    expect(stable.outputs.channel).toBe('latest')
    expect(stable.outputs.name).toBe('@seve2us/dsh-awake')
    expect(stable.outputs.version).toBe('1.2.3')

    const beta = resolveChannel('0.2.8-beta.0')
    expect(beta.result.status).toBe(0)
    expect(beta.outputs.channel).toBe('beta')
    expect(beta.outputs.version).toBe('0.2.8-beta.0')
  })

  it('拒绝 rc 等其他版本格式，防止误入 latest', () => {
    for (const version of ['0.1.0-rc.0', '0.2.8-beta', '0.2.8-alpha.1', '0.2.8-beta.0.1', 'not-a-version']) {
      const outcome = resolveChannel(version)
      expect(outcome.result.status, version).not.toBe(0)
      expect(outcome.content, version).toBe('')
      expect(outcome.result.stderr, version).toContain('unsupported release version')
    }
  })

  it('正式版发布到默认 latest 且不带 beta tag', () => {
    const { result, calls } = runPublish({ channel: 'latest', version: '1.2.3' })
    expect(result.status).toBe(0)
    expect(calls[0]).toBe('npm view @seve2us/dsh-awake@1.2.3 version')
    const publishCall = calls[1]
    expect(publishCall).toBe('npm publish /tmp/pkg.tgz --access public')
    expect(publishCall).not.toContain('--tag')
    expect(publishCall).not.toContain('beta')
  })

  it('beta 预发布显式写 beta 通道，绝不写 latest', () => {
    const { result, calls } = runPublish({ channel: 'beta', version: '0.2.8-beta.0' })
    expect(result.status).toBe(0)
    expect(calls[0]).toBe('npm view @seve2us/dsh-awake@0.2.8-beta.0 version')
    const publishCall = calls[1]
    expect(publishCall).toBe('npm publish /tmp/pkg.tgz --access public --tag beta')
    expect(publishCall).not.toContain('latest')
  })

  it('npm 版本已存在时跳过 publish 但仍创建对应 GitHub Release', () => {
    const { result, calls } = runPublish({ channel: 'beta', version: '0.2.8-beta.0', npmExists: true })
    expect(result.status).toBe(0)
    expect(calls).toEqual(['npm view @seve2us/dsh-awake@0.2.8-beta.0 version'])
    expect(result.stdout).toContain('already published; skipping')

    const release = runRelease({ channel: 'beta', version: '0.2.8-beta.0', ghExists: false })
    expect(release.result.status).toBe(0)
    expect(release.calls).toHaveLength(2)
    expect(release.calls[1]).toContain('--prerelease')
  })

  it('正式版创建非 prerelease Release，beta 创建 prerelease Release', () => {
    const stable = runRelease({ channel: 'latest', version: '1.2.3' })
    expect(stable.result.status).toBe(0)
    expect(stable.calls[1]).toBe('gh release create v1.2.3 /tmp/pkg.tgz --generate-notes --title v1.2.3')
    expect(stable.calls[1]).not.toContain('--prerelease')

    const beta = runRelease({ channel: 'beta', version: '0.2.8-beta.0' })
    expect(beta.result.status).toBe(0)
    expect(beta.calls[1]).toBe('gh release create v0.2.8-beta.0 /tmp/pkg.tgz --generate-notes --title v0.2.8-beta.0 --prerelease')
  })

  it('GitHub Release 已存在时跳过创建', () => {
    const { result, calls } = runRelease({ channel: 'latest', version: '1.2.3', ghExists: true })
    expect(result.status).toBe(0)
    expect(calls).toEqual(['gh release view v1.2.3'])
    expect(result.stdout).toContain('already exists; skipping')
  })
})
