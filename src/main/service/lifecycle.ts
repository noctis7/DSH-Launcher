/**
 * Lifecycle Manager — event-driven state machine orchestrating DSH:
 * single-instance lock → spawn → readiness probe → open browser → hold, then
 * orderly stop. Exposes idempotent `start()` / `stop()` for the GUI, plus a
 * one-shot `run()` convenience for the headless CLI.
 */

import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import type { LauncherConfig } from './config.ts'
import type { Logger } from './log.ts'
import type { LifecycleState } from '../../shared/types/lifecycle.ts'
import { ProcessDriver } from './processDriver.ts'
import { probeOnce, waitUntilReady } from './probe.ts'
import { killTree } from './killTree.ts'
import { attachToJobObject } from './jobObject.ts'
import { openBrowser } from './browser.ts'
import { release, tryAcquire, readLock } from './singleInstance.ts'
import type { LockData } from './singleInstance.ts'

export type { LifecycleState }

/** How long to wait for DSH to print its authenticated entry URL after the port opens. */
const ENTRY_URL_TIMEOUT_MS = 5_000
const ANSI_ESCAPE_RE = /\u001B\[[0-9;]*[A-Za-z]/g
const ENTRY_URL_RE = /^dsh web:\s+(https?:\/\/\S+)/

export interface LifecycleOptions {
  config: LauncherConfig
  logger: Logger
  onState?: (state: LifecycleState, detail?: string) => void
}

export class Lifecycle {
  private driver: ProcessDriver | undefined
  private lockData: LockData | undefined
  private state: LifecycleState = 'idle'
  private startPromise: Promise<boolean> | undefined
  private stopPromise: Promise<void> | undefined
  private stopRequested = false
  private detectedEntryUrl: string | undefined
  private runResolve: ((code: number) => void) | undefined
  private readonly opts: LifecycleOptions

  constructor(opts: LifecycleOptions) {
    this.opts = opts
  }

  private get cfg(): LauncherConfig {
    return this.opts.config
  }

  private get logger(): Logger {
    return this.opts.logger
  }

  get currentState(): LifecycleState {
    return this.state
  }

  /**
   * DSH ≥ 0.3 prints a tokenized entry URL (e.g. `dsh web: http://…/?token=…`).
   * Opening the bare host:port returns 401, so browser handoff must use this.
   */
  get entryUrl(): string | undefined {
    return this.detectedEntryUrl
  }

  /**
   * Swap in a freshly loaded config. A save while DSH is running previously
   * left this instance holding the old config object, so the next stop/start
   * silently reused the old port and command.
   */
  updateConfig(config: LauncherConfig): void {
    this.opts.config = config
  }

  private setState(state: LifecycleState, detail?: string): void {
    this.state = state
    if (state === 'idle' || state === 'failed' || state === 'already-running') {
      this.detectedEntryUrl = undefined
    }
    this.opts.onState?.(state, detail)
  }

  /**
   * Start DSH (idempotent). Resolves `true` once ready, `false` if it failed or
   * was already running elsewhere.
   */
  start(): Promise<boolean> {
    if (this.state === 'starting' || this.state === 'waiting-ready' || this.state === 'running') {
      return this.startPromise ?? Promise.resolve(true)
    }
    if (this.state === 'stopping') {
      // A save may request a restart while the previous stop is still running.
      return (this.stopPromise ?? Promise.resolve()).then(() => this.start())
    }
    this.stopRequested = false
    this.detectedEntryUrl = undefined
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = undefined
    })
    return this.startPromise
  }

  /** Stop DSH and return to `idle` (idempotent). Always stops, ignoring detach. */
  async stop(): Promise<void> {
    if (this.state === 'stopping') {
      await this.stopPromise
      return
    }
    if (this.state === 'idle') return

    this.stopRequested = true
    this.setState('stopping')

    const task = this.doStop()
    this.stopPromise = task
    try {
      await task
    } finally {
      if (this.stopPromise === task) this.stopPromise = undefined
    }
  }

  private async doStop(): Promise<void> {
    const cfg = this.cfg
    const logger = this.logger
    const driver = this.driver

    if (driver && driver.running) {
      if (process.platform === 'win32') {
        // Windows cannot deliver a console Ctrl+C to a child without native
        // code, so `taskkill /T /F` is the whole-tree stop (also reaches agent
        // shell jobs DSH may have spawned). If taskkill is unavailable, fall
        // back to terminating the direct child. See ARCHITECTURE.md §4.4.
        logger.info('stopping DSH process tree (taskkill /T /F)')
        await killTree(driver.pid)
        let gone = await driver.waitForExit(1_000)
        if (!gone) {
          logger.info('taskkill unavailable or incomplete; terminating DSH directly')
          driver.gracefulStop()
          gone = await driver.waitForExit(2_000)
        }
        if (!gone) logger.warn('DSH may still be running')
      } else {
        logger.info('sending SIGINT (graceful shutdown)...')
        driver.gracefulStop()
        const clean = await driver.waitForExit(cfg.shutdownTimeoutMs)
        if (clean) {
          logger.ok('DSH exited cleanly')
        } else {
          logger.warn(`graceful shutdown timed out after ${cfg.shutdownTimeoutMs}ms; force-killing process group`)
          await killTree(driver.pid)
          await driver.waitForExit(2_000)
        }
      }
    } else {
      logger.info('DSH is not running')
    }

    // A stop during 'starting'/'waiting-ready' must not leave the in-flight
    // doStart() racing the next start (e.g. a port change saved mid-start).
    const pendingStart = this.startPromise
    if (pendingStart) await pendingStart.catch(() => undefined)

    release(this.lockData)
    this.lockData = undefined
    this.driver = undefined
    this.setState('idle')
  }

  /** Headless convenience: start, then resolve `run()` with the exit code on stop. */
  requestShutdown(code = 0): void {
    void this.stop().then(() => this.runResolve?.(code))
  }

  async run(): Promise<number> {
    const ok = await this.start()
    if (!ok) return 1
    return new Promise<number>(resolve => {
      this.runResolve = resolve
    })
  }

  private async doStart(): Promise<boolean> {
    const cfg = this.cfg
    const logger = this.logger
    this.setState('starting')

    // Reset any state left by a previous run.
    this.driver = undefined
    this.lockData = undefined

    // 1. Single-instance lock.
    const lockData: LockData = {
      pid: process.pid,
      port: cfg.port,
      url: cfg.url,
      startedAt: new Date().toISOString(),
    }
    this.lockData = lockData

    if (tryAcquire(lockData) === 'already-running') {
      const prev = readLock()
      const url = prev?.url ?? cfg.url
      this.setState('already-running', url)
      logger.info(`another launcher is already running (pid ${prev?.pid ?? '?'}) on ${url}`)
      return false
    }

    // 2. Port already serving — e.g. a manually started DSH or an orphan.
    if (await probeOnce(cfg.host, cfg.port)) {
      if (this.stopRequested) {
        release(this.lockData)
        this.lockData = undefined
        return false
      }
      this.setState('already-running', cfg.url)
      logger.info(`port ${cfg.host}:${cfg.port} is already serving`)
      release(this.lockData)
      this.lockData = undefined
      return false
    }

    // 3. Optional first-time frontend build (source mode).
    if (cfg.ensureBuilt) {
      this.ensureBuilt()
    }
    if (this.stopRequested) {
      release(this.lockData)
      this.lockData = undefined
      return false
    }

    // 4. Spawn DSH.
    logger.info(`starting: ${cfg.command.join(' ')}`)
    logger.info(`working directory: ${cfg.cwd}`)

    const childExit = { code: null as number | null, signal: null as string | null, happened: false }
    const abort = new AbortController()

    const driver = new ProcessDriver({
      command: cfg.command,
      cwd: cfg.cwd,
      shell: cfg.shell,
      stdio: cfg.stdio,
      env: { ...process.env, ...cfg.env },
      onLog: (line, stream) => {
        this.observeStartupLine(line)
        logger.child(stream)(line)
      },
      onExit: (code, signal) => {
        childExit.code = code
        childExit.signal = signal
        childExit.happened = true
        abort.abort()
        if (this.state === 'stopping') return
        // Unexpected exit while running (post-ready): surface it.
        if (this.state === 'running') {
          logger.error(`DSH exited unexpectedly (code=${code}, signal=${signal})`)
          release(this.lockData)
          this.lockData = undefined
          this.driver = undefined
          this.setState('failed')
          this.runResolve?.(code ?? 1)
        }
        // During 'starting'/'waiting-ready' the probe loop below handles it.
      },
    })
    this.driver = driver

    try {
      driver.start()
    } catch (err) {
      logger.error(`failed to start DSH: ${(err as Error).message}`)
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      this.setState('failed')
      return false
    }

    // Phase 2: kernel-level orphan protection. No-op in Phase 1.
    attachToJobObject(driver.pid ?? 0)

    // 5. Readiness probe, aborting early if the child dies first.
    this.setState('waiting-ready')
    logger.info(`waiting for ${cfg.url} to become ready (timeout ${cfg.readyTimeoutMs}ms) ...`)
    const startedAt = Date.now()
    let lastProgress = 0
    try {
      await waitUntilReady(cfg.host, cfg.port, cfg.readyTimeoutMs, {
        signal: abort.signal,
        onTick: elapsed => {
          if (elapsed - lastProgress >= 5_000) {
            lastProgress = elapsed
            logger.info(`still waiting (${Math.round(elapsed / 1000)}s) ...`)
          }
        },
      })
    } catch (err) {
      if (childExit.happened) {
        if (!this.stopRequested) {
          logger.error(`DSH exited before becoming ready (code=${childExit.code}, signal=${childExit.signal})`)
        }
      } else {
        if (!this.stopRequested) {
          logger.error(`readiness failed: ${(err as Error).message}`)
          await killTree(driver.pid)
        }
      }
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      if (!this.stopRequested) this.setState('failed')
      return false
    }

    if (this.stopRequested) {
      // stop() already killed the child tree; only clean our bookkeeping here.
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      return false
    }

    // DSH >= 0.3 opens the HTTP port slightly before it prints the tokenized
    // `dsh web:` URL. Wait for that line so the browser handoff authenticates
    // instead of landing on a 401 response.
    const entryUrl = await this.waitForEntryUrl(ENTRY_URL_TIMEOUT_MS, abort.signal)
    if (this.stopRequested) {
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      return false
    }
    if (childExit.happened) {
      logger.error(`DSH exited before publishing its web entry URL (code=${childExit.code}, signal=${childExit.signal})`)
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      this.setState('failed')
      return false
    }

    const readyMs = Date.now() - startedAt
    logger.ok(`DSH is ready at ${cfg.url} (${readyMs}ms)`)

    // 6. Open the browser, then enter running.
    if (cfg.autoOpen) {
      if (entryUrl === undefined) {
        logger.warn('no authenticated entry URL found in DSH output; falling back to the base URL')
      }
      await this.openBrowserSafe(entryUrl ?? cfg.url)
    }
    if (this.stopRequested) {
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      return false
    }

    this.setState('running', cfg.url)
    if (childExit.happened) {
      // Died in the tiny window between readiness and running.
      release(this.lockData)
      this.lockData = undefined
      this.driver = undefined
      this.setState('failed')
      return false
    }
    return true
  }

  /** Capture the first `dsh web: <url>` line printed by the child. */
  private observeStartupLine(line: string): void {
    if (this.detectedEntryUrl !== undefined) return
    const cleaned = line.replace(ANSI_ESCAPE_RE, '').trim()
    const match = ENTRY_URL_RE.exec(cleaned)
    if (match?.[1] === undefined) return
    try {
      const url = new URL(match[1])
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        this.detectedEntryUrl = url.href
      }
    } catch {
      // Ignore malformed announcements and keep waiting for another line.
    }
  }

  private async waitForEntryUrl(timeoutMs: number, signal: AbortSignal): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs
    while (
      this.detectedEntryUrl === undefined &&
      Date.now() < deadline &&
      !signal.aborted &&
      !this.stopRequested
    ) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return this.detectedEntryUrl
  }

  private async openBrowserSafe(url: string): Promise<void> {
    try {
      await openBrowser(url)
      this.logger.ok(`opened browser: ${this.redactUrl(url)}`)
    } catch (err) {
      this.logger.warn(
        `could not open browser (${(err as Error).message}); open the dsh web URL printed in the log manually`,
      )
    }
  }

  /** Keep the launch token out of the launcher's own log line. */
  private redactUrl(url: string): string {
    try {
      const parsed = new URL(url)
      parsed.searchParams.delete('token')
      return parsed.href
    } catch {
      return url
    }
  }

  /** Run the configured build command when the frontend dist is missing. */
  private ensureBuilt(): void {
    const cfg = this.cfg
    const distIndex = join(cfg.cwd, 'apps', 'web', 'dist', 'index.html')
    if (existsSync(distIndex)) return
    this.logger.info(`frontend dist not found (${distIndex}); building...`)
    const buildCommand = cfg.ensureBuildCommand[0]
    if (buildCommand === undefined) {
      throw new Error('ensureBuildCommand is empty')
    }
    const result = spawnSync(buildCommand, cfg.ensureBuildCommand.slice(1), {
      cwd: cfg.cwd,
      env: { ...process.env, ...cfg.env },
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    if (result.error) {
      throw new Error(`build command failed to start: ${result.error.message}`)
    }
    if (result.status !== 0) {
      throw new Error(`build command exited with code ${result.status}`)
    }
  }
}
