import { beforeEach, describe, expect, it, vi } from 'vitest'
const files = vi.hoisted(() => ({ readFile: vi.fn() }))
const processes = vi.hoisted(() => ({ execFile: vi.fn() }))
vi.mock('node:fs/promises', () => files)
vi.mock('node:child_process', () => ({ execFile: processes.execFile }))
import {
  createDefaultProcessIdentityProbe,
  parseBootId,
  parseDarwinLstart,
  parseLinuxProcStat,
  sameProcessStartScheme,
} from '../../src/bridge/process-identity.js'

/** Fields after `comm` (procfs fields 3..22+): state at index 0, starttime at index 19. */
const procStat = (state: string, starttime: string, pid = 4242, comm = 'node') =>
  `${pid} (${comm}) ${state} 1 1 1 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 ${starttime} 266176 100 4294967295`

describe('parseBootId', () => {
  it('accepts strict UUIDs and normalizes them to lowercase', () => {
    expect(parseBootId('ECAB9957-86AC-4936-8B36-D8802787F604')).toBe('ecab9957-86ac-4936-8b36-d8802787f604')
    expect(parseBootId('  ecab9957-86ac-4936-8b36-d8802787f604\n')).toBe('ecab9957-86ac-4936-8b36-d8802787f604')
  })
  it('rejects malformed identifiers', () => {
    expect(parseBootId('')).toBeUndefined()
    expect(parseBootId('   ')).toBeUndefined()
    expect(parseBootId('ecab995786ac49368b36d8802787f604')).toBeUndefined()
    expect(parseBootId('ecab9957-86ac-4936-8b36-d8802787f60')).toBeUndefined()
    expect(parseBootId('ecab9957-86ac-4936-8b36-d8802787f6040')).toBeUndefined()
    expect(parseBootId('zcab9957-86ac-4936-8b36-d8802787f604')).toBeUndefined()
    expect(parseBootId('{ecab9957-86ac-4936-8b36-d8802787f604}')).toBeUndefined()
    expect(parseBootId('not a boot id at all')).toBeUndefined()
  })
})

describe('parseLinuxProcStat', () => {
  it('reports the raw scheduler ticks without claiming liveness for a running process', () => {
    expect(parseLinuxProcStat(procStat('R', '12345'))).toEqual({ processStart: 'linux-ticks:12345' })
    expect(parseLinuxProcStat(procStat('S', '7', 99, 'worker'), 99)).toEqual({ processStart: 'linux-ticks:7' })
  })
  it('survives comm values with spaces, nested parentheses and newlines', () => {
    expect(parseLinuxProcStat(procStat('S', '5', 99, 'web worker: worker 1'), 99)).toEqual({ processStart: 'linux-ticks:5' })
    expect(parseLinuxProcStat(procStat('R', '6', 99, 'weird)comm)name'), 99)).toEqual({ processStart: 'linux-ticks:6' })
    expect(parseLinuxProcStat(procStat('R', '8', 99, 'multi\nline (comm)'), 99)).toEqual({ processStart: 'linux-ticks:8' })
  })
  it('flags zombie and dead states', () => {
    expect(parseLinuxProcStat(procStat('Z', '42'))).toEqual({ dead: true, processStart: 'linux-ticks:42' })
    expect(parseLinuxProcStat(procStat('X', '43'))).toEqual({ dead: true, processStart: 'linux-ticks:43' })
  })
  it('rejects a mismatched pid when an expectation is given', () => {
    expect(parseLinuxProcStat(procStat('R', '12345', 4242), 99)).toBeNull()
    expect(parseLinuxProcStat(procStat('R', '12345', 4242), 4242)).not.toBeNull()
  })
  it.each([
    '',
    'no parentheses here',
    '4242 (unclosed R 1 1 1 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345',
    '(node) R 1 1 1 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345',
    'abcd (node) R 1 1 1 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345',
    '0 (node) R 1 1 1 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345',
    procStat('r', '12345'),
    procStat('run', '12345'),
    procStat('R', 'ticks'),
    '4242 (node) R 1 1 1 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0',
  ])('rejects malformed input: %s', raw => {
    expect(parseLinuxProcStat(raw)).toBeNull()
  })
})

describe('parseDarwinLstart', () => {
  it('normalizes C-locale timestamps, including single-digit days', () => {
    expect(parseDarwinLstart('Mon Dec  1 14:43:17 2025')).toBe('darwin-lstart:Mon Dec 1 14:43:17 2025')
    expect(parseDarwinLstart('Wed Dec 21 14:43:17 2025')).toBe('darwin-lstart:Wed Dec 21 14:43:17 2025')
    expect(parseDarwinLstart('  Mon Dec\t1 14:43:17 2025\n')).toBe('darwin-lstart:Mon Dec 1 14:43:17 2025')
  })
  it.each(['', 'mon dec 1 14:43:17 2025', 'Mon Dec 1 14:43 2025', 'Mon Dec 1 14:43:17', '2025-12-01 14:43:17', 'Mon Dec 111 14:43:17 2025'])('rejects %j', raw => {
    expect(parseDarwinLstart(raw)).toBeUndefined()
  })
})

describe('sameProcessStartScheme', () => {
  it('compares values only within the identical scheme', () => {
    expect(sameProcessStartScheme('linux-ticks:1', 'linux-ticks:2')).toBe(true)
    expect(sameProcessStartScheme('a:b', 'a:c')).toBe(true)
    expect(sameProcessStartScheme('linux-ticks:1', 'darwin-lstart:Mon Dec 1 14:43:17 2025')).toBe(false)
    expect(sameProcessStartScheme('linux-ticks:1', '12345')).toBe(false)
    expect(sameProcessStartScheme('12345', 'linux-ticks:1')).toBe(false)
    expect(sameProcessStartScheme(':x', 'linux-ticks:1')).toBe(false)
    expect(sameProcessStartScheme('', '')).toBe(false)
  })
})

describe('createDefaultProcessIdentityProbe', () => {
  beforeEach(() => {
    files.readFile.mockReset()
    processes.execFile.mockReset()
    processes.execFile.mockImplementation((_command: string, _args: readonly string[], _options: unknown, callback: (error: Error) => void) => {
      callback(new Error('not mocked'))
    })
  })

  it('caches non-empty identities per probe instance without sticking to transient failures', async () => {
    if (process.platform === 'linux') {
      files.readFile.mockImplementation(async (path: string) =>
        path === '/proc/sys/kernel/random/boot_id' ? 'ECAB9957-86AC-4936-8B36-D8802787F604\n' : procStat('R', '12345', process.pid))
    } else if (process.platform === 'darwin') {
      processes.execFile.mockImplementation((_command: string, args: readonly string[], _options: unknown, callback: (error: null, result: { stdout: string }) => void) => {
        callback(null, { stdout: args[0] === '-n' ? 'ECAB9957-86AC-4936-8B36-D8802787F604\n' : 'Mon Dec  1 14:43:17 2025' })
      })
    }
    const probe = createDefaultProcessIdentityProbe()
    const first = await probe.getCurrent()
    const second = await probe.getCurrent()
    expect(second).toBe(first)
    const other = createDefaultProcessIdentityProbe()
    expect(await other.getCurrent()).not.toBe(first)
  })

  it.runIf(process.platform === 'linux')('reads boot id and self stat once on Linux, retrying after transient empty failures', async () => {
    files.readFile.mockImplementation(async (path: string) =>
      path === '/proc/sys/kernel/random/boot_id' ? 'ECAB9957-86AC-4936-8B36-D8802787F604\n' : procStat('R', '12345', process.pid))
    const probe = createDefaultProcessIdentityProbe()
    await expect(probe.getCurrent()).resolves.toEqual({ bootId: 'ecab9957-86ac-4936-8b36-d8802787f604', processStart: 'linux-ticks:12345' })
    await expect(probe.getCurrent()).resolves.toEqual({ bootId: 'ecab9957-86ac-4936-8b36-d8802787f604', processStart: 'linux-ticks:12345' })
    expect(files.readFile).toHaveBeenCalledTimes(2)
    expect(await inspectProbe(probe)).toBeNull()
    files.readFile.mockRejectedValueOnce(new Error('denied'))
    expect(await inspectProbe(probe)).toBeNull()
    files.readFile.mockImplementation(async (path: string) => procStat('Z', '9', Number(path.split('/')[2])))
    expect(await inspectProbe(probe)).toEqual({ dead: true, processStart: 'linux-ticks:9' })
    const degraded = createDefaultProcessIdentityProbe()
    files.readFile.mockRejectedValue(new Error('gone'))
    await expect(degraded.getCurrent()).resolves.toEqual({})
    expect(await inspectProbe(degraded)).toBeNull()
    files.readFile.mockImplementation(async (path: string) =>
      path === '/proc/sys/kernel/random/boot_id' ? 'ECAB9957-86AC-4936-8B36-D8802787F604\n' : procStat('R', '12345', process.pid))
    await expect(degraded.getCurrent()).resolves.toEqual({ bootId: 'ecab9957-86ac-4936-8b36-d8802787f604', processStart: 'linux-ticks:12345' })
  })

  it.runIf(process.platform === 'darwin')('uses sysctl and ps with a C locale on macOS, caching the result', async () => {
    processes.execFile.mockImplementation((_command: string, args: readonly string[], _options: unknown, callback: (error: unknown, result?: { stdout: string }) => void) => {
      callback(null, { stdout: args[0] === '-n' ? 'ECAB9957-86AC-4936-8B36-D8802787F604\n' : 'Mon Dec  1 14:43:17 2025' })
    })
    const probe = createDefaultProcessIdentityProbe()
    await expect(probe.getCurrent()).resolves.toEqual({ bootId: 'ecab9957-86ac-4936-8b36-d8802787f604', processStart: 'darwin-lstart:Mon Dec 1 14:43:17 2025' })
    await expect(probe.getCurrent()).resolves.toEqual({ bootId: 'ecab9957-86ac-4936-8b36-d8802787f604', processStart: 'darwin-lstart:Mon Dec 1 14:43:17 2025' })
    expect(processes.execFile).toHaveBeenCalledTimes(2)
    expect(processes.execFile.mock.calls[1][2]).toMatchObject({ env: expect.objectContaining({ LC_ALL: 'C', TZ: 'UTC' }) })
    processes.execFile.mockImplementation((_command: string, _args: readonly string[], _options: unknown, callback: (error: Error) => void) => callback(new Error('no such process')))
    expect(await inspectProbe(probe)).toBeNull()
    processes.execFile.mockImplementation((_command: string, _args: readonly string[], _options: unknown, callback: (error: null, result?: { stdout: string }) => void) => callback(null, { stdout: 'garbage' }))
    expect(await inspectProbe(probe)).toBeNull()
  })

  it.runIf(process.platform !== 'linux' && process.platform !== 'darwin')('resolves an empty identity and null inspections on unsupported platforms', async () => {
    const probe = createDefaultProcessIdentityProbe()
    await expect(probe.getCurrent()).resolves.toEqual({})
    await expect(probe.inspectProcess(4242)).resolves.toBeNull()
  })
})

async function inspectProbe(probe: ReturnType<typeof createDefaultProcessIdentityProbe>) {
  return probe.inspectProcess(4242)
}
