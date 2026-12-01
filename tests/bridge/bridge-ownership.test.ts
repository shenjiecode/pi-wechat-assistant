import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { acquireBridgeLock, releaseBridgeLock, requestBridgeHandoff, handoffRequested } from '../../src/bridge/bridge-ownership.js'
import { inspectBridgeLock } from '../../src/bridge/bridge-lock.js'
import { defaultProcessIdentityProbe, type ProcessIdentityProbe } from '../../src/bridge/process-identity.js'

describe('cooperative ownership with real filesystem contention', () => {
  let directory: string
  let file: string
  beforeEach(async () => {
    const root = path.resolve('node_modules/.cache')
    await fs.mkdir(root, { recursive: true })
    directory = await fs.mkdtemp(path.join(root, 'bridge-ownership-'))
    file = path.join(directory, 'session.lock')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const child of children) child.kill('SIGKILL')
    children.length = 0
    await fs.rm(directory, { recursive: true, force: true })
  })
  const children: ChildProcess[] = []
  const owner = () => ({ kind: 'current' as const, pid: process.pid, sessionId: 'old', protocol: 1 })
  const spawnLiveHolder = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' })
    children.push(child)
    return child
  }

  it('allows only one concurrent acquisition', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => acquireBridgeLock(file, `session-${i}`)))
    expect(results.filter(result => result.success)).toHaveLength(1)
  })

  it('never releases a different instance, including a restart in the same process', async () => {
    await acquireBridgeLock(file, 'new')
    await releaseBridgeLock(file, 'old')
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'new' })
  })

  it('requests draining without replacing ownership and waits for release', async () => {
    await acquireBridgeLock(file, 'old')
    const pending = requestBridgeHandoff(file, owner(), 2_000)
    await expect.poll(() => handoffRequested(file, 'old')).toBe(true)
    expect(await handoffRequested(file, 'new')).toBe(false)
    expect((await acquireBridgeLock(file, 'new')).success).toBe(false)
    await releaseBridgeLock(file, 'old')
    await pending
    expect((await acquireBridgeLock(file, 'new')).success).toBe(true)
    expect(await handoffRequested(file, 'old')).toBe(false)
  })

  it('leaves the old lock intact on timeout and removes the request', async () => {
    await acquireBridgeLock(file, 'old')
    const error = await requestBridgeHandoff(file, owner(), 40).then(() => { throw new Error('expected timeout') }, error => error as Error & { code?: string })
    expect(error.code).toBe('HANDOFF_TIMEOUT')
    expect(error.message).toContain('不会继续后台重试')
    expect(error.message).toContain('session.lock')
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'old' })
    expect(await handoffRequested(file, 'old')).toBe(false)
  })

  it('cancels a pending request without stealing the lock', async () => {
    await acquireBridgeLock(file, 'old')
    const abort = new AbortController()
    const pending = requestBridgeHandoff(file, owner(), 2_000, abort.signal)
    const rejected = expect(pending).rejects.toThrow()
    await expect.poll(() => handoffRequested(file, 'old')).toBe(true)
    abort.abort()
    await rejected
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'old' })
    expect(await handoffRequested(file, 'old')).toBe(false)
  })

  it('rejects an owner that changed while the confirmation dialog was open', async () => {
    await acquireBridgeLock(file, 'new')
    await expect(requestBridgeHandoff(file, owner())).rejects.toThrow('已变化')
    expect(await handoffRequested(file, 'new')).toBe(false)
  })

  it('requires manual stop for legacy owners', async () => {
    await fs.writeFile(file, JSON.stringify({ pid: process.pid, sessionId: 'legacy' }))
    await expect(requestBridgeHandoff(file, { ...owner(), sessionId: 'legacy', protocol: undefined })).rejects.toMatchObject({ code: 'HANDOFF_UNSUPPORTED' })
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'legacy' })
  })

  it('reports wait progress at most once per five seconds and stops after release', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const progress = vi.fn()
    await acquireBridgeLock(file, 'old')
    const pending = requestBridgeHandoff(file, owner(), 30_000, undefined, progress)
    await expect.poll(() => progress.mock.calls.length).toBe(1)
    expect(progress).toHaveBeenLastCalledWith(0)
    now += 5_000
    await expect.poll(() => progress.mock.calls.length).toBe(2)
    expect(progress).toHaveBeenLastCalledWith(5_000)
    now += 1_000
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(progress).toHaveBeenCalledTimes(2)
    await releaseBridgeLock(file, 'old')
    await pending
    now += 5_000
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(progress).toHaveBeenCalledTimes(2)
  })

  it('does not let a failed progress observer interrupt handoff', async () => {
    await acquireBridgeLock(file, 'old')
    const progress = vi.fn(() => { throw new Error('UI unavailable') })
    const pending = requestBridgeHandoff(file, owner(), 2_000, undefined, progress)
    await expect.poll(() => progress.mock.calls.length).toBe(1)
    await releaseBridgeLock(file, 'old')
    await pending
    expect(await inspectBridgeLock(file)).toEqual({ kind: 'missing' })
  })

  it('reports ownership changes during a pending handoff without replacing the new owner', async () => {
    await acquireBridgeLock(file, 'old')
    const pending = requestBridgeHandoff(file, owner(), 2_000)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'HANDOFF_OWNER_CHANGED' })
    await expect.poll(() => handoffRequested(file, 'old')).toBe(true)
    await fs.writeFile(file, JSON.stringify({ pid: process.pid, sessionId: 'new', protocol: 1 }))
    await rejected
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'new' })
    expect(await handoffRequested(file, 'old')).toBe(false)
  })

  it('distinguishes unreadable lock state from changed ownership during handoff', async () => {
    await acquireBridgeLock(file, 'old')
    const pending = requestBridgeHandoff(file, owner(), 2_000)
    const rejected = expect(pending).rejects.toMatchObject({ code: 'HANDOFF_LOCK_UNKNOWN' })
    await expect.poll(() => handoffRequested(file, 'old')).toBe(true)
    await fs.writeFile(file, 'invalid-json')
    await rejected
    expect(await fs.readFile(file, 'utf8')).toBe('invalid-json')
    expect(await handoffRequested(file, 'old')).toBe(false)
  })

  it('serializes stale-lock cleanup as well as initial creation', async () => {
    // The child has exited: use a confirmed ESRCH PID rather than assuming an arbitrary PID is dead.
    const { spawnSync } = await import('node:child_process')
    const child = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
    expect(child.status).toBe(0)
    await fs.writeFile(file, JSON.stringify({ pid: child.pid, sessionId: 'stale' }))
    expect(await inspectBridgeLock(file)).toMatchObject({ kind: 'stale' })
    const results = await Promise.all(['a', 'b', 'c'].map(id => acquireBridgeLock(file, id)))
    expect(results.filter(result => result.success)).toHaveLength(1)
  })

  it('records the probe identity in newly written locks', async () => {
    const identity = await defaultProcessIdentityProbe.getCurrent()
    expect((await acquireBridgeLock(file, 'identity')).success).toBe(true)
    const lock = JSON.parse(await fs.readFile(file, 'utf8'))
    if (identity.bootId) expect(lock.bootId).toBe(identity.bootId)
    if (identity.processStart) expect(lock.processStart).toBe(identity.processStart)
    if (process.platform === 'linux') {
      expect(lock.bootId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(lock.processStart).toMatch(/^linux-ticks:\d+$/)
    }
  })

  it('records an injected probe identity verbatim', async () => {
    const probe: ProcessIdentityProbe = {
      getCurrent: async () => ({ bootId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', processStart: 'linux-ticks:424242' }),
      inspectProcess: async () => null,
    }
    expect((await acquireBridgeLock(file, 'injected', probe)).success).toBe(true)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
      pid: process.pid, sessionId: 'injected', protocol: 1,
      bootId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', processStart: 'linux-ticks:424242',
    })
  })

  it('takes over a live reused PID when the boot id mismatches', async () => {
    const child = spawnLiveHolder()
    const identity = await defaultProcessIdentityProbe.getCurrent()
    if (!identity.bootId) return // this platform cannot verify boot identity; fail-closed behavior is covered elsewhere
    await fs.writeFile(file, JSON.stringify({ pid: child.pid, sessionId: 'live', protocol: 1, bootId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }))
    expect((await acquireBridgeLock(file, 'new')).success).toBe(true)
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'new', pid: process.pid })
  })

  it('takes over a live reused PID when the process start mismatches', async () => {
    const child = spawnLiveHolder()
    const inspected = await defaultProcessIdentityProbe.inspectProcess(child.pid)
    if (!inspected?.processStart) return // this platform cannot verify process start times
    const mismatch = inspected.processStart.startsWith('darwin-lstart:')
      ? (inspected.processStart === 'darwin-lstart:Thu Jan 1 00:00:00 1970' ? 'darwin-lstart:Fri Jan 2 00:00:00 1970' : 'darwin-lstart:Thu Jan 1 00:00:00 1970')
      : (inspected.processStart === 'linux-ticks:0' ? 'linux-ticks:1' : 'linux-ticks:0')
    await fs.writeFile(file, JSON.stringify({ pid: child.pid, sessionId: 'live', protocol: 1, processStart: mismatch }))
    expect((await acquireBridgeLock(file, 'new')).success).toBe(true)
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'new', pid: process.pid })
  })

  it('keeps a live owner whose recorded identity matches this boot', async () => {
    const child = spawnLiveHolder()
    const identity = await defaultProcessIdentityProbe.getCurrent()
    const inspected = await defaultProcessIdentityProbe.inspectProcess(child.pid)
    const lockIdentity = {
      ...(identity.bootId ? { bootId: identity.bootId } : {}),
      ...(identity.processStart && inspected?.processStart ? { processStart: inspected.processStart } : {}),
    }
    if (!lockIdentity.bootId && !lockIdentity.processStart) return // unsupported platform: PID-only checks stay fail-closed
    await fs.writeFile(file, JSON.stringify({ pid: child.pid, sessionId: 'live', protocol: 1, ...lockIdentity }))
    expect((await acquireBridgeLock(file, 'new')).success).toBe(false)
    expect(await inspectBridgeLock(file)).toMatchObject({ sessionId: 'live' })
  })
})
