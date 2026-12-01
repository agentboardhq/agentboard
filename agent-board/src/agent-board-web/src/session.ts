/**
 * Where the workspace token lives in this browser, and for how long.
 *
 * The token is not a password: it is the workspace admin credential. It reads every project, mints
 * and revokes agents, and writes under any label. Persisting it to disk is therefore a real trade,
 * which is why "keep me signed in" is opt-in and off by default — somebody who does not read the
 * checkbox gets the shorter-lived choice.
 *
 * Every read and write is wrapped, because both storage APIs throw rather than return null in a
 * private window or when site data is blocked. A browser that refuses to store the token still signs
 * in perfectly well for the current page; it simply will not survive a reload, which is the honest
 * outcome and better than a sign-in screen that appears broken.
 *
 * The module exists at all so the two rules below are structural rather than remembered. Both are
 * the kind a caller forgets exactly once, in the path that is hardest to test by hand.
 */
const TOKEN = 'board-token'

/** Removes the token from BOTH stores, always. */
function forget(store: Storage) {
  try { store.removeItem(TOKEN) } catch { /* blocked storage has nothing to remove */ }
}

/**
 * The token this browser is holding, from either store.
 *
 * localStorage is consulted first only so a remembered token wins if both somehow hold one; that
 * cannot happen through <see cref="signIn"/>, and preferring the longer-lived copy is the behaviour
 * a user would expect if it ever did.
 */
export function storedToken(): string {
  try { return localStorage.getItem(TOKEN) ?? sessionStorage.getItem(TOKEN) ?? '' }
  catch { return '' }
}

/** Whether this browser was asked to remember, so the checkbox can show the state the user is in. */
export function isRemembered(): boolean {
  try { return localStorage.getItem(TOKEN) !== null } catch { return false }
}

/**
 * Store the token in exactly one place.
 *
 * Clearing both first is the whole point: switching "keep me signed in" on or off would otherwise
 * leave the previous copy behind, so a user who unticked the box would still have a token on disk
 * and no way to discover it.
 */
export function signIn(token: string, remember: boolean) {
  signOut()
  try { (remember ? localStorage : sessionStorage).setItem(TOKEN, token) }
  catch { /* the caller holds the token in memory; this session works, a reload will not */ }
}

/**
 * Forget the token everywhere.
 *
 * Unconditionally both stores, never "the one we think we used". A sign-out that consults the
 * current preference is a sign-out that leaves a remembered token behind the moment the preference
 * and the stored copy disagree — which is precisely what a half-finished switch leaves behind.
 */
export function signOut() {
  forget(localStorage)
  forget(sessionStorage)
}
