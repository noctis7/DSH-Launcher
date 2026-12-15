/**
 * EnvironmentDetector (§4.5) — probe the prerequisites for launching DSH:
 * the system Node (DSH runs on the user's `node`, not Electron's embedded one),
 * pnpm (source-mode build), npx (npm-mode launch), plus a source-directory
 * sanity check. Used by the first-run wizard's "检测环境" button. Zero
 * dependencies; `spawnSync` keeps it synchronous and simple.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EnvReport, SourceDirCheck, ToolCheck } from '../../shared/types/env.ts'
import type { Locale } from '../../shared/types/i18n.ts'
import { translate } from '../../shared/i18n/index.ts'

/** Fallback when a source checkout has no readable `engines.node` (npm/custom modes). */
const DEFAULT_NODE_RANGE = '^24.22.3 || >=26.13.1'

interface Semver {
  major: number
  minor: number
  patch: number
}

type ComparatorOp = '^' | '>=' | '>' | '<=' | '<' | '='

interface NodeComparator {
  op: ComparatorOp
  version: Semver
}

type NodeRange = NodeComparator[][]

const parseVersion = (version: string): Semver | null => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

const compareVersion = (a: Semver, b: Semver): number =>
  a.major - b.major || a.minor - b.minor || a.patch - b.patch

/** Parse the `^`, comparators and `||` alternatives used by DSH's engines.node. */
const parseRange = (range: string): NodeRange | null => {
  const alternatives: NodeRange = []
  for (const alternative of range.split('||')) {
    const comparators: NodeComparator[] = []
    for (const token of alternative.trim().split(/\s+/).filter(Boolean)) {
      const m = /^(>=|<=|>|<|=|\^)?\s*v?(\d+)\.(\d+)\.(\d+)$/.exec(token)
      if (!m) return null
      comparators.push({
        op: (m[1] ?? '=') as ComparatorOp,
        version: { major: Number(m[2]), minor: Number(m[3]), patch: Number(m[4]) },
      })
    }
    if (comparators.length === 0) return null
    alternatives.push(comparators)
  }
  return alternatives
}

const matchesComparator = (version: Semver, comparator: NodeComparator): boolean => {
  const cmp = compareVersion(version, comparator.version)
  switch (comparator.op) {
    case '>=': return cmp >= 0
    case '>': return cmp > 0
    case '<=': return cmp <= 0
    case '<': return cmp < 0
    case '=': return cmp === 0
    case '^': {
      if (cmp < 0) return false
      let upper: Semver
      if (comparator.version.major > 0) {
        upper = { major: comparator.version.major + 1, minor: 0, patch: 0 }
      } else if (comparator.version.minor > 0) {
        upper = { major: 0, minor: comparator.version.minor + 1, patch: 0 }
      } else {
        upper = { major: 0, minor: 0, patch: comparator.version.patch + 1 }
      }
      return compareVersion(version, upper) < 0
    }
  }
}

const satisfiesRange = (version: Semver, range: NodeRange): boolean =>
  range.some(comparators => comparators.every(c => matchesComparator(version, c)))

/** Read the source checkout's own Node requirement so it follows DSH upgrades. */
const readSourceNodeRange = (dshPath: string): string | null => {
  if (dshPath === '') return null
  try {
    const pkg = JSON.parse(readFileSync(join(dshPath, 'package.json'), 'utf8')) as {
      engines?: { node?: unknown }
    }
    return typeof pkg.engines?.node === 'string' ? pkg.engines.node : null
  } catch {
    return null
  }
}

/** Run `command --version` and return its first stdout line, or null on failure. */
function runVersion(command: string): { version: string | null; error: string | null } {
  // Windows `.cmd`/`.exe` shims can't be spawned directly without a shell, so
  // route through cmd.exe (avoids `shell: true`, which trips Node's DEP0190).
  const res = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/c', command, '--version'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    : spawnSync(command, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
  if (res.error) return { version: null, error: res.error.message }
  if (res.status !== 0) return { version: null, error: `exit code ${res.status}` }
  const version = (res.stdout ?? '').trim().split(/\r?\n/)[0] ?? ''
  return version === '' ? { version: null, error: 'no output' } : { version, error: null }
}

const checkNode = (locale: Locale, rangeText: string, range: NodeRange | null): ToolCheck => {
  const { version, error } = runVersion('node')
  if (version === null) {
    return {
      name: 'Node.js',
      ok: false,
      detail: error ?? translate(locale, 'detect.notFound'),
      hint: translate(locale, 'detect.nodeInstall'),
    }
  }
  const parsed = parseVersion(version)
  const ok = parsed !== null && range !== null && satisfiesRange(parsed, range)
  return {
    name: 'Node.js',
    ok,
    detail: version,
    hint: ok ? undefined : translate(locale, 'detect.nodeUpgrade', { range: rangeText }),
  }
}

const checkCommand = (label: string, command: string, hint: string, locale: Locale): ToolCheck => {
  const { version, error } = runVersion(command)
  return {
    name: label,
    ok: version !== null,
    detail: version ?? error ?? translate(locale, 'detect.notFound'),
    hint: version === null ? hint : undefined,
  }
}

const checkSourceDir = (dshPath: string, locale: Locale): SourceDirCheck | null => {
  if (dshPath === '') return null
  const hasPackageJson = existsSync(join(dshPath, 'package.json'))
  const hasCliEntry = existsSync(join(dshPath, 'apps', 'cli', 'lib', 'bin.js'))
  const hasWebDist = existsSync(join(dshPath, 'apps', 'web', 'dist', 'index.html'))
  const ok = hasPackageJson && hasCliEntry && hasWebDist
  return {
    path: dshPath,
    ok,
    hasPackageJson,
    hasCliEntry,
    hasWebDist,
    detail: ok
      ? translate(locale, 'detect.dirOk')
      : translate(locale, 'detect.dirInvalid', {
          pkg: hasPackageJson ? '✓' : '✗',
          cli: hasCliEntry ? '✓' : '✗',
          web: hasWebDist ? '✓' : '✗',
        }),
  }
}

/** Full environment report, optionally validating a chosen source directory. */
export function detectEnv(dshPath = '', locale: Locale = 'zh-CN'): EnvReport {
  let nodeRangeText = DEFAULT_NODE_RANGE
  let nodeRange = parseRange(DEFAULT_NODE_RANGE)
  const sourceNodeRange = readSourceNodeRange(dshPath)
  if (sourceNodeRange !== null) {
    const parsed = parseRange(sourceNodeRange)
    if (parsed !== null) {
      nodeRangeText = sourceNodeRange
      nodeRange = parsed
    }
  }
  return {
    node: checkNode(locale, nodeRangeText, nodeRange),
    pnpm: checkCommand('pnpm', 'pnpm', translate(locale, 'detect.pnpmInstall'), locale),
    npx: checkCommand('npx', 'npx', translate(locale, 'detect.npxInstall'), locale),
    sourceDir: checkSourceDir(dshPath, locale),
    checkedAt: Date.now(),
  }
}
