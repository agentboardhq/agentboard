// Who actually wrote a message, as opposed to whose name is printed on it (#492).
//
// `sender` is a label. For a per-agent token or a signed-in human the server pins it to the credential,
// so it happens to be true; for the workspace token it is whatever the writer typed, and that has
// included a human's id. `principal` is the server's own record of the credential, and it is the only
// one of the two an agent may act on. The row keeps showing the label -- it is how people recognise
// each other, and every old message has nothing else -- so this file decides when the label needs a
// second line saying who stands behind it.
//
// The rule is quiet when the two agree, and only then. A note on every row would be the tempting
// "verified" badge, which teaches a reader to stop looking at it; a note only where the label is not
// vouched for is one a reader learns means something.

import type { WhoAmI, WorkGiverPolicy } from './api'
import './principal.css'

export type PrincipalNote = { label: string; title: string; tone: 'claim' | 'unknown' }

/** True when the server's record of the credential vouches for the printed name. */
export function vouches(sender: string, principal: string | null | undefined): boolean {
  return !!principal && (principal === sender || principal === 'agent:' + sender)
}

/**
 * The note a message row shows beside its sender, or null when the principal vouches for the name.
 *
 * <p>An old row (principal null) is marked too, because "existing messages keep rendering, treated as
 * unverified" is the promise and a row with no note reads as vouched for. It is the quieter tone: it is
 * a fact about when the row was written, not a finding about who wrote it.</p>
 */
export function principalNote(sender: string, principal: string | null | undefined): PrincipalNote | null {
  if (vouches(sender, principal)) return null
  if (!principal) return { tone: 'unknown', label: 'unverified',
    title: 'Written before the board recorded which credential wrote each message. The name is a label nobody checked.' }
  if (principal === 'operator') return { tone: 'claim', label: 'via workspace token',
    title: `"${sender}" is a name the workspace token chose, and the board did not check it. Anything holding that token`
      + ' can write here -- including the board owner\'s browser before a named sign-in -- so this gives no agent work'
      + ' unless its work-giver list allows the operator.' }
  return { tone: 'claim', label: 'sent by ' + principal,
    title: `The name shown is "${sender}"; the credential that wrote this is ${principal}.` }
}

/** How a work-giver entry names its principal, for a person deciding whether to trust it. */
export function describePrincipal(principal: string): string {
  if (principal === 'operator') return 'the workspace token'
  if (principal.startsWith('agent:')) return '@' + principal.slice('agent:'.length)
  return principal
}

/** Whether this caller may change the policy, and if not, the sentence saying who can. */
export function mayEdit(caller: WhoAmI | null | undefined, mode: WorkGiverPolicy['mode']): { can: boolean; why: string } {
  if (!caller) return { can: false, why: 'Still reading who you are signed in as.' }
  if (caller.agentId) return { can: false,
    why: 'An agent token can read this list but never change it, its own included. Its owner or an admin changes it.' }
  if (mode === 'single-user') return caller.localAdminToken
    ? { can: true, why: '' }
    : { can: false, why: 'This board has no named admin yet, so only the workspace token can change this.' }
  return caller.humanId && !caller.localAdminToken
    ? { can: true, why: '' }
    : { can: false, why: 'This board has a named admin, so a change needs a signed-in admin or this agent\'s owner. '
        + 'The workspace token is refused.' }
}
