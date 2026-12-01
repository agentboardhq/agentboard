/**
 * Which release this browser has already been shown, and how two versions compare.
 *
 * The whole module exists so the Releases marker can be honest about one thing: "there are notes here
 * you have not read". Every rule below is there because the obvious version of it lies.
 *
 * WHY localStorage AND NOT sessionStorage. `session.ts` deliberately defaults the workspace token to
 * sessionStorage, and the same reasoning gives the opposite answer here. The token is a credential and
 * the cost of keeping it is a credential on disk; a version string is neither secret nor identifying,
 * so there is nothing to weigh against usefulness. And "have I read these notes" is a fact about the
 * reader, not about the tab: sessionStorage would re-mark the nav in every new tab, and this board is
 * used in long sessions with several open at once. A marker that reappears on a board that has not
 * changed is a marker people learn to ignore within a day, which costs more than it ever buys back --
 * the same reason a first visit is deliberately silent.
 *
 * Every read and write is wrapped, because both storage APIs THROW rather than returning null in a
 * private window or when site data is blocked. A browser that refuses to store this still runs the
 * whole board; it simply never shows a marker, which is the honest degradation. The alternative --
 * treating a blocked read as "nothing stored, so mark everything" -- would put a permanent dot on the
 * nav of exactly the browsers that can never clear it.
 */
const SEEN = 'board-release-seen'

/** `0.10.0` has to sort above `0.9.0`, so the parts are numbers and never characters. */
const NUMERIC = /^\d+$/

/**
 * A version as its numeric parts, or `[]` for anything this cannot read.
 *
 * `unknown` is a real answer from `/version` -- the endpoint falls back to it when the assembly carries
 * no informational version -- and a prerelease suffix is a plausible one. Both reduce to "no opinion"
 * rather than to a guess: a comparison invented from `unknown` would either mark every reader forever
 * or silence the marker on a board that really had moved, and neither failure announces itself.
 */
function parts(version: string): number[] {
  const core = (version || '').trim().split(/[-+]/)[0]
  const segments = core.split('.')
  return segments.every(segment => NUMERIC.test(segment)) ? segments.map(Number) : []
}

/**
 * Negative, zero or positive the way a comparator is, and `null` when either side is not a version
 * this can read.
 *
 * Missing trailing parts count as zero, so `0.5` and `0.5.0` are the same release rather than two.
 * A prerelease compares equal to its release for the same reason as above: the suffix is dropped, so
 * `0.6.0-rc1` and `0.6.0` do not mark each other. That errs towards silence, which is the direction a
 * marker is allowed to be wrong in.
 */
export function compareVersions(a: string, b: string): number | null {
  const left = parts(a), right = parts(b)
  if (!left.length || !right.length) return null
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference) return difference < 0 ? -1 : 1
  }
  return 0
}

/** Whether `version` is a release later than `seen`. False whenever either is unreadable, so an
 *  unparseable stored value is a reason to say nothing rather than a reason to shout. */
export const isNewerRelease = (version: string, seen: string): boolean =>
  (compareVersions(version, seen) ?? 0) > 0

/**
 * The newest release this browser has been shown, or null when it has never been shown one -- which is
 * a first visit and must stay silent. A stored value that no longer parses is treated as null for the
 * same reason: it cannot be compared, so it cannot support a claim that something is new.
 */
export function lastSeenRelease(): string | null {
  try {
    const stored = localStorage.getItem(SEEN)
    return stored && parts(stored).length ? stored : null
  } catch { return null }
}

/**
 * Record that this browser has now been shown `version`, and answer with what it is holding.
 *
 * A HIGH-WATER MARK, NOT THE LAST THING SEEN, and that is the whole answer to a rollback. When the
 * board reports something OLDER than the stored version -- a redeploy of yesterday's image -- nothing
 * is new, so nothing is marked and the stored value does not move down. Had it moved down, rolling
 * forward again to the version the reader had already read would put a marker on notes they read last
 * week: a false positive, which is the one kind of wrong this marker cannot afford, because every one
 * of them teaches the reader that the dot means nothing.
 *
 * What that costs: a rollback to a version this browser genuinely never saw is not marked either. The
 * client holds one string and cannot tell "0.4.0, which I skipped" from "0.4.0, which I read before
 * 0.5.0" -- and a marker that guesses is worse than one that stays quiet.
 *
 * `seen` is passed in rather than re-read so the caller's in-memory value survives a storage failure:
 * a browser that cannot write must not forget, within the page, what it has already shown.
 */
export function recordRelease(version: string, seen: string | null): string {
  const keep = seen && !isNewerRelease(version, seen) ? seen : version
  try { localStorage.setItem(SEEN, keep) } catch { /* the marker is off for this browser; the board is not */ }
  return keep
}
