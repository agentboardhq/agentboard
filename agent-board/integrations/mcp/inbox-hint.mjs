// This is advisory enrichment after the actual tool operation. Never leak an error body or
// turn a committed write into an error that invites the caller to repeat it.
export async function inboxHint({base, token, label, fetchImpl = fetch, timeoutMs = 1500}) {
  try {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(label)) return {status:'unknown'}
    const response = await fetchImpl(base + '/api/v1/consumers/inbox/' + encodeURIComponent(label), {
      redirect:'error', headers:{Authorization:'Bearer ' + token}, signal:AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return {status:'unknown'}
    const value = await response.json()
    if (value.status !== 'known' || typeof value.hasNewMessages !== 'boolean' ||
        typeof value.initialized !== 'boolean' || !Number.isSafeInteger(value.afterId) || value.afterId < 0 ||
        typeof value.recipient !== 'string' || value.consumer !== value.recipient + ':' + label ||
        value.recipientMode !== 'direct') return {status:'unknown'}
    return {status:'known', hasNewMessages:value.hasNewMessages, consumer:value.consumer,
      afterId:value.afterId, initialized:value.initialized, recipient:value.recipient, recipientMode:'direct'}
  } catch { return {status:'unknown'} }
}
