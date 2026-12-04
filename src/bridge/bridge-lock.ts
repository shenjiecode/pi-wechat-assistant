import { readFile } from 'node:fs/promises'
import { defaultProcessIdentityProbe, parseBootId, sameProcessStartScheme, type ProcessIdentity, type ProcessIdentityProbe } from './process-identity.js'

export type BridgeLockState =
  | { kind: 'missing' }
  | { kind: 'unknown'; reason: string; pid?: number }
  | { kind: 'current' | 'other' | 'stale'; pid: number; sessionId: string; protocol?: number }

/** Read-only diagnostic. A live PID is evidence of lock ownership, not bridge health.
 * Boot identity and process start time guard against PID reuse; unavailable probes
 * degrade to the plain PID liveness check, which fails closed. */
export async function inspectBridgeLock(file: string, probe: ProcessIdentityProbe = defaultProcessIdentityProbe): Promise<BridgeLockState> {
  let value: unknown
  try { value = JSON.parse(await readFile(file, 'utf8')) }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' } : { kind: 'unknown', reason: '锁文件不可读或格式无效' }
  }
  const lock = value as { pid?: unknown; sessionId?: unknown; protocol?: unknown; bootId?: unknown; processStart?: unknown } | null
  if (!lock || typeof lock.pid !== 'number' || !Number.isSafeInteger(lock.pid) || lock.pid <= 0
    || typeof lock.sessionId !== 'string' || !lock.sessionId.trim()) {
    return { kind: 'unknown', reason: '锁文件内容无效' }
  }
  const owner = { pid: lock.pid, sessionId: lock.sessionId, ...(lock.protocol === 1 ? { protocol: 1 } : {}) }
  const lockBootId = typeof lock.bootId === 'string' ? parseBootId(lock.bootId) ?? '' : ''
  const lockProcessStart = typeof lock.processStart === 'string' ? lock.processStart.trim() : ''
  const current = lockBootId || (lock.pid === process.pid && lockProcessStart)
    ? await probe.getCurrent().catch((): ProcessIdentity => ({})) : undefined
  const currentBootId = current?.bootId ? parseBootId(current.bootId) ?? '' : ''
  // A different boot session proves reuse of this PID, including our own after a reboot.
  if (lockBootId && currentBootId && lockBootId !== currentBootId) return { kind: 'stale', ...owner }
  if (lock.pid === process.pid) {
    const reused = Boolean(lockProcessStart && current?.processStart
      && sameProcessStartScheme(lockProcessStart, current.processStart) && lockProcessStart !== current.processStart)
    return reused ? { kind: 'stale', ...owner } : { kind: 'current', ...owner }
  }
  try { process.kill(lock.pid, 0) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ESRCH' ? { kind: 'stale', ...owner }
      : { kind: 'unknown', pid: lock.pid, reason: code === 'EPERM' ? '无权限检查持锁进程' : '无法检查持锁进程' }
  }
  const inspected = await probe.inspectProcess(lock.pid).catch(() => null)
  if (inspected?.dead) return { kind: 'stale', ...owner }
  const reused = Boolean(lockProcessStart && inspected?.processStart
    && sameProcessStartScheme(lockProcessStart, inspected.processStart) && lockProcessStart !== inspected.processStart)
  return reused ? { kind: 'stale', ...owner } : { kind: 'other', ...owner }
}

export function describeBridgeLock(state: BridgeLockState): string {
  switch (state.kind) {
    case 'other': return `其他 pi 进程持有微信桥接锁（PID ${state.pid}）。本会话不能直接发送；${state.protocol === 1
      ? '支持协作交接；请执行 /wechat start 按接管设置请求交接，或先在持锁会话执行 /wechat stop。'
      : '该锁未声明协作交接支持，可能仍运行旧版扩展；请升级并重启持锁会话，或先在那里执行 /wechat stop，再在本会话执行 /wechat start。'}`
    case 'current': return `本进程持有微信桥接锁（PID ${state.pid}，${state.protocol === 1 ? '支持协作交接' : '未声明协作交接支持'}），实际运行状态以本会话状态为准。`
    case 'stale': return `旧桥接进程已退出（PID ${state.pid}），启动时可接管失效锁。`
    case 'missing': return '未发现微信桥接锁。'
    case 'unknown': return `无法确认微信桥接锁状态${state.pid ? `（PID ${state.pid}）` : ''}：${state.reason}。请检查文件或进程权限，不会自动接管。`
  }
}

/** Only fixed state labels and numeric metadata may enter diagnostic logs. */
export function bridgeLockMetadata(state: BridgeLockState): string {
  return `owner=${state.kind} ownerPid=${'pid' in state ? state.pid ?? 'unknown' : 'none'} protocol=${'protocol' in state && state.protocol === 1 ? 1 : 'undeclared'}`
}

export function bridgeStartBlocker(state: BridgeLockState, interactive: boolean): { code: string; message: string } | undefined {
  if (state.kind === 'unknown') return { code: 'LOCK_UNKNOWN', message: describeBridgeLock(state) }
  if (state.kind !== 'other' && state.kind !== 'current') return
  if (state.protocol !== 1) return {
    code: 'HANDOFF_UNSUPPORTED',
    message: `微信桥接未启动：持锁会话（PID ${state.pid}）未声明协作交接支持，可能仍运行旧版扩展。请升级并重启持锁会话，或先在那里执行 /wechat stop 后重试。`,
  }
  if (!interactive) return {
    code: 'HANDOFF_NON_INTERACTIVE',
    message: `微信桥接未启动：当前不是交互式 TUI（无界面或非交互模式，如 RPC / bot 会话），不会弹出接管确认。持锁会话 PID ${state.pid}；请先在旧会话执行 /wechat stop，再在本会话执行 /wechat start。`,
  }
}
