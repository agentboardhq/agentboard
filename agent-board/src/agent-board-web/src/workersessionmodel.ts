/** All timestamps are UTC ISO strings (Z or +00:00, optionally 1–7 fractional digits). */
export type WorkerSessionInput = {
  now: number
  host: { status: string; observedAt: string; receivedAt: string; stale: boolean } | null
  activity: {
    runId: string; taskId: number | null; status: string
    observedAt: string; receivedAt: string
    /** Supply only the latest unresolved control, never a control inferred from prose. */
    control: { messageId: number; channel: string; mode: 'run' | 'clarification'; canSteer: boolean; transport?: 'channel' | 'conversation' } | null
  } | null
  activityReadFailed: boolean
}

export type WorkerFreshness = 'fresh' | 'stale' | 'unknown'
export type WorkerLifecycle = 'listening' | 'working' | 'awaiting-input' | 'stopped' | 'failed' | 'unknown'
export type WorkerRunState = 'starting' | 'running' | 'awaiting-input' | 'cancellation-requested' | 'interrupted' | 'completed' | 'cancelled' | 'failed' | 'unknown'
/** Exact correlation evidence, not authorization. The caller binds the authenticated recipient. */
export type WorkerSessionTarget = {
  mode: 'run' | 'clarification'; runId: string; taskId: number; messageId: number; channel: string; transport?: 'channel' | 'conversation'
}
export type WorkerSessionModel = {
  worker: { freshness: WorkerFreshness; lifecycle: WorkerLifecycle }
  /** State is the last valid report; freshness/readFailed determine whether it is live. */
  run: { freshness: WorkerFreshness; state: WorkerRunState; readFailed: boolean }
  attention: 'none' | 'unknown' | 'input-needed' | 'review-needed' | 'failed'
  /** Preparation targets only. No task acceptance, tool approval or budget grant is represented. */
  actions: { answer: WorkerSessionTarget | null; steer: WorkerSessionTarget | null; stop: WorkerSessionTarget | null }
}

export const WORKER_SESSION_FRESHNESS_MS = 300_000

function timestamp(value: string): { milliseconds: number; remainder: number } | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(?:Z|\+00:00)$/.exec(value)
  if (!match) return null
  const fraction = (match[2] ?? '').padEnd(7, '0')
  const normalized = `${match[1]}.${fraction.slice(0, 3)}Z`
  const parsed = Date.parse(normalized)
  // Date.parse normalizes impossible calendar dates; those must not unlock controls.
  // Keep sub-millisecond evidence separately so truncation cannot hide future reports.
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === normalized
    ? { milliseconds: parsed, remainder: Number(fraction.slice(3)) / 10_000 } : null
}

function freshness(evidence: { observedAt: string; receivedAt: string } | null, now: number): WorkerFreshness {
  if (!evidence || !Number.isFinite(now)) return 'unknown'
  const observed = timestamp(evidence.observedAt), received = timestamp(evidence.receivedAt)
  if (!observed || !received || observed.milliseconds > received.milliseconds
    || (observed.milliseconds === received.milliseconds && observed.remainder > received.remainder)
    || received.milliseconds > now || received.remainder > now - received.milliseconds) return 'unknown'
  return now - observed.milliseconds <= WORKER_SESSION_FRESHNESS_MS
    && now - received.milliseconds <= WORKER_SESSION_FRESHNESS_MS ? 'fresh' : 'stale'
}

const positiveId = (value: number | null): value is number => Number.isSafeInteger(value) && value! > 0
const exactText = (value: string) => typeof value === 'string' && value.length > 0 && value.trim() === value && !/\s|[\u0000-\u001f\u007f]/.test(value)

/**
 * Pure projection of self-reported evidence. Recompute as time advances and clear controls
 * when a question resolves. Consumers must still enforce current generation, duplicate,
 * principal and board/host gates at submission; this input cannot prove those permissions.
 * A successful activity read is required even for durable answers, but its report may be old.
 */
export function deriveWorkerSession(input: WorkerSessionInput): WorkerSessionModel {
  const { now, host, activity } = input
  const hostFreshness = freshness(host, now)
  const workerFreshness = hostFreshness === 'unknown' || (host && typeof host.stale !== 'boolean')
    ? 'unknown' : host?.stale ? 'stale' : hostFreshness
  const lifecycle: WorkerLifecycle = workerFreshness === 'fresh' && host
    && ['listening', 'working', 'awaiting-input', 'stopped', 'failed'].includes(host.status)
    ? host.status as WorkerLifecycle : 'unknown'
  const activityFreshness = freshness(activity, now)
  const state: WorkerRunState = activityFreshness !== 'unknown' && activity
    && ['starting', 'running', 'awaiting-input', 'cancellation-requested', 'interrupted', 'completed', 'cancelled', 'failed'].includes(activity.status)
    ? activity.status as WorkerRunState : 'unknown'
  const readFailed = input.activityReadFailed !== false
  const actions: WorkerSessionModel['actions'] = { answer: null, steer: null, stop: null }
  const control = activity?.control
  if (!readFailed && activityFreshness !== 'unknown' && activity && control
    && positiveId(activity.taskId) && positiveId(control.messageId)
    && exactText(activity.runId) && (control.transport === 'conversation' ? control.channel === ''
      : (control.transport === undefined || control.transport === 'channel') && exactText(control.channel))
    && typeof control.canSteer === 'boolean') {
    const target: WorkerSessionTarget = { mode: control.mode, runId: activity.runId,
      taskId: activity.taskId, messageId: control.messageId, channel: control.channel,
      ...(control.transport ? { transport: control.transport } : {}) }
    if (control.mode === 'clarification' && state === 'awaiting-input') {
      actions.answer = target
      actions.stop = target
    } else if (control.mode === 'run' && activityFreshness === 'fresh'
      && workerFreshness === 'fresh' && (lifecycle === 'working' || lifecycle === 'awaiting-input')
      && (state === 'running' || state === 'awaiting-input')) {
      actions.stop = target
      if (control.canSteer === true) actions.steer = target
    }
  }
  const attention: WorkerSessionModel['attention'] = state === 'completed' ? 'review-needed'
    : state === 'failed' || lifecycle === 'failed' ? 'failed'
    : state === 'awaiting-input' || lifecycle === 'awaiting-input' ? 'input-needed'
    : state === 'unknown' || readFailed ? 'unknown' : 'none'
  return { worker: { freshness: workerFreshness, lifecycle },
    run: { freshness: activityFreshness, state, readFailed }, attention, actions }
}
