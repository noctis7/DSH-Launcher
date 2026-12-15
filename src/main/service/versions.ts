/**
 * Version lookup for the settings page. The launcher version comes from
 * Electron (`app.getVersion()`); the DSH version is read from the checkout's
 * package.json. npm-mode DSH is not resolved locally (querying npx would hit
 * the registry), so it reports `null` and the UI shows a localized fallback.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LauncherConfig } from '../../shared/types/config.ts'

const readPackageVersion = (dir: string): string | null => {
  if (dir === '') return null
  const candidates = [join(dir, 'package.json'), join(dir, 'apps', 'cli', 'package.json')]
  for (const file of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }
      if (typeof pkg.version === 'string' && pkg.version.trim() !== '') return pkg.version.trim()
    } catch {
      // Missing/unreadable package.json: try the next candidate.
    }
  }
  return null
}

/** Read the configured DSH version from the local source checkout when available. */
export const readDshVersion = (
  cfg: Pick<LauncherConfig, 'launchMode' | 'dshPath' | 'cwd'>,
): string | null => {
  if (cfg.launchMode === 'source') return readPackageVersion(cfg.dshPath)
  if (cfg.launchMode === 'custom') return readPackageVersion(cfg.cwd)
  return null
}
