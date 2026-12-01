export type WorkerDeliveryState = 'draft' | 'posting' | 'posted' | 'steering-accepted'
  | 'clarification-delivered' | 'stop-requested' | 'cancellation-confirmed' | 'refused' | 'delivery-uncertain'

export type WorkerDeliveryStatusProps = {
  state?: WorkerDeliveryState | null
  messageHref?: string | null
}

const labels: Record<WorkerDeliveryState, string> = {
  draft: 'Draft · not sent.',
  posting: 'Posting board message…',
  posted: 'Posted to board · worker delivery unconfirmed.',
  'steering-accepted': 'Steering accepted · work completion unconfirmed.',
  'clarification-delivered': 'Clarification delivered · task resumption unconfirmed.',
  'stop-requested': 'Stop requested · cancellation unconfirmed.',
  'cancellation-confirmed': 'Cancellation confirmed.',
  refused: 'Delivery refused.',
  'delivery-uncertain': 'Delivery uncertain · receipt or refusal unconfirmed.',
}

// Accept only the exact local route: URL normalization could silently change a supplied target.
function workerDeliveryMessageHref(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^#message\/([1-9][0-9]*)$/.exec(value)
  return match && match[0] === value && Number.isSafeInteger(Number(match[1])) ? value : null
}

// The trusted caller supplies receipt evidence. Posting results and message prose cannot
// establish worker acceptance, cancellation, execution success, or permission to act.
export function WorkerDeliveryStatus({ state, messageHref }: WorkerDeliveryStatusProps) {
  const label = typeof state === 'string' && Object.hasOwn(labels, state)
    ? labels[state] : 'Delivery status unavailable.'
  const href = workerDeliveryMessageHref(messageHref)
  return <p role="status" aria-label="Worker delivery status" aria-live="polite" aria-atomic="true">
    {label}{href && <> <a href={href}>View board message</a></>}
  </p>
}
