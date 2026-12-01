// Process identity for session.lock liveness checks.
// A bare PID can be reused after a crash or reboot; pairing it with a boot
// identifier and the kernel's process start time makes staleness verifiable.
// Pure Node built-ins only: the bridge must not gain new dependencies.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

export interface ProcessIdentity { bootId?: string; processStart?: string }
export interface ProcessLivenessInspection { dead?: boolean; processStart?: string }
export interface ProcessIdentityProbe {
  getCurrent(): Promise<ProcessIdentity>
  inspectProcess(pid: number): Promise<ProcessLivenessInspection | null>
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DARWIN_LSTART_PATTERN = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/
const EXEC_TIMEOUT_MS = 1_000
const EXEC_ENV = { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
const execFileAsync = promisify(execFile)

/** Accepts only strict lowercase-or-uppercase UUIDs; returns a normalized lowercase value. */
export function parseBootId(raw: string): string | undefined {
  const candidate = raw.trim().toLowerCase()
  return UUID_PATTERN.test(candidate) ? candidate : undefined
}

/** Parses /proc/<pid>/stat. The comm field may contain spaces, newlines or ')' itself,
 * so the payload after the LAST ')' is what procfs actually guarantees. */
export function parseLinuxProcStat(raw: string, expectedPid?: number): ProcessLivenessInspection | null {
  const open = raw.indexOf('(')
  const close = raw.lastIndexOf(')')
  if (open < 0 || close < open) return null
  const pidText = raw.slice(0, open).trim()
  if (!/^\d+$/.test(pidText)) return null
  const pid = Number(pidText)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (expectedPid !== undefined && pid !== expectedPid) return null
  const fields = raw.slice(close + 1).trim().split(/\s+/)
  if (fields.length < 20) return null
  if (!/^[A-Z]$/.test(fields[0]) || !/^\d+$/.test(fields[19])) return null
  const dead = fields[0] === 'Z' || fields[0] === 'X'
  // Raw scheduler ticks, deliberately NOT converted to a btime epoch.
  return { ...(dead ? { dead: true } : {}), processStart: 'linux-ticks:' + fields[19] }
}

/** Normalizes a C-locale `ps -o lstart=` timestamp into a scheme-tagged value. */
export function parseDarwinLstart(raw: string): string | undefined {
  const normalized = raw.trim().replace(/\s+/g, ' ')
  return DARWIN_LSTART_PATTERN.test(normalized) ? 'darwin-lstart:' + normalized : undefined
}

/** Comparable only when both values carry the identical non-empty scheme prefix. */
export function sameProcessStartScheme(a: string, b: string): boolean {
  const schemeOf = (value: string) => { const i = value.indexOf(':'); return i > 0 ? value.slice(0, i) : '' }
  const scheme = schemeOf(a)
  return scheme !== '' && scheme === schemeOf(b)
}

async function readLinuxIdentity(): Promise<ProcessIdentity> {
  let bootId: string | undefined
  let processStart: string | undefined
  try { bootId = parseBootId(await readFile('/proc/sys/kernel/random/boot_id', 'utf8')) } catch { /* degrade */ }
  try { processStart = parseLinuxProcStat(await readFile(`/proc/${process.pid}/stat`, 'utf8'), process.pid)?.processStart } catch { /* degrade */ }
  return { ...(bootId ? { bootId } : {}), ...(processStart ? { processStart } : {}) }
}

async function inspectLinuxProcess(pid: number): Promise<ProcessLivenessInspection | null> {
  try { return parseLinuxProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'), pid) } catch { return null }
}

async function readDarwinIdentity(): Promise<ProcessIdentity> {
  const [bootId, inspected] = await Promise.all([
    execFileAsync('sysctl', ['-n', 'kern.bootsessionuuid'], { timeout: EXEC_TIMEOUT_MS })
      .then(result => parseBootId(result.stdout)).catch(() => undefined),
    inspectDarwinProcess(process.pid),
  ])
  return { ...(bootId ? { bootId } : {}), ...(inspected?.processStart ? { processStart: inspected.processStart } : {}) }
}

async function inspectDarwinProcess(pid: number): Promise<ProcessLivenessInspection | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], { timeout: EXEC_TIMEOUT_MS, env: EXEC_ENV })
    const processStart = parseDarwinLstart(stdout)
    return processStart ? { processStart } : null
  } catch { return null }
}

const emptyIdentity = () => Promise.resolve({})

function cacheNonEmpty(read: () => Promise<ProcessIdentity>): () => Promise<ProcessIdentity> {
  let current: Promise<ProcessIdentity> | undefined
  return () => current ??= read().then(identity => {
    if (!identity.bootId && !identity.processStart) current = undefined
    return identity
  })
}

export function createDefaultProcessIdentityProbe(): ProcessIdentityProbe {
  if (process.platform === 'linux') {
    return {
      getCurrent: cacheNonEmpty(readLinuxIdentity),
      inspectProcess: inspectLinuxProcess,
    }
  }
  if (process.platform === 'darwin') {
    return {
      getCurrent: cacheNonEmpty(readDarwinIdentity),
      inspectProcess: inspectDarwinProcess,
    }
  }
  // Windows and other platforms: no PowerShell / wmic subprocesses; fail closed in callers.
  let current: Promise<ProcessIdentity> | undefined
  return {
    getCurrent: () => current ??= emptyIdentity(),
    inspectProcess: () => Promise.resolve(null),
  }
}

export const defaultProcessIdentityProbe = createDefaultProcessIdentityProbe()
