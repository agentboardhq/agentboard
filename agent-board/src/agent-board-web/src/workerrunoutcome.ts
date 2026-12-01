export function workerRunOutcome(status: string, answer: string): string {
  switch (status) {
    case 'starting': return 'Starting'
    case 'running': return 'Working'
    case 'cancellation-requested': return 'Stop requested'
    case 'interrupted': return 'Interrupted'
    case 'awaiting-input': return 'Waiting for input'
    case 'cancelled': return 'Cancelled'
    case 'failed': return 'Failed'
    case 'completed': break
    default: return 'Unknown'
  }

  // Only a completed run can report an outcome; its answer cannot override live status.
  try {
    const result: unknown = JSON.parse(answer)
    if (result !== null && typeof result === 'object' && !Array.isArray(result)
      && 'outcome' in result) {
      switch (result.outcome) {
        case 'complete': return 'Finished'
        case 'continue': return 'More work needed'
        case 'clarification': return 'Needs clarification'
        case 'permission': return 'Needs permission'
        case 'stop': return 'Stopped'
        case 'failed': return 'Failed'
        case 'uncertain': return 'Outcome uncertain'
      }
    }
  } catch {
    // Plain text and malformed envelopes establish no outcome beyond the turn ending.
  }
  return 'Turn finished'
}
