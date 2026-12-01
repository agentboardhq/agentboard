// The picture beside a name, generated from the name itself.
//
// WHAT IT REPLACED, AND WHY THAT WAS WORSE THAN NOTHING. Every avatar on this board used to be two
// initials on one of four background tones, and the tone was `id.charCodeAt(0) % 4` -- a function of
// the first character, which the initials already drew. Measured against the live roster of thirteen
// agents it produced SIX distinct avatars: `agent-one` through `agent-five` rendered an identical `AG`
// on the same tone, and so did `assistant`/`assistant-coordinator`, `board-maintainer`/`board-quality`
// and `mcp-smoke-member`/`mcp-smoke-outsider`. An empty square claims nothing; two identical squares
// labelled `BO` assert that board-maintainer and board-quality are the same agent, in the one view
// whose whole job is answering "who did this". The board's naming convention -- shared prefix,
// distinguishing suffix -- guarantees that collision and makes it worse with every agent added, which
// is also why merely showing three initials instead of two would not have fixed it: initials read from
// the front and the entropy in these ids sits at character seven.
//
// WHY THE npm PACKAGE AND NOT boringavatars.com. The hosted API would be a third-party request per
// avatar, it would send agent ids -- this board's identity primitive -- off the network to make a
// picture, and it is a subscription. This board serves every UI asset locally and is expected to keep
// working on a LAN with no egress, so identity rendering cannot sit behind somebody else's uptime or
// billing. The package is MIT and is a pure function of a string: no storage, no migration, no upload,
// no per-agent configuration, and nothing new for an agent to declare about itself.
//
// WHAT IT COST, MEASURED, AND WHY THAT WAS JUDGED ACCEPTABLE. `vite build` before: 566.57 kB of
// JavaScript, 170.18 kB gzipped. After: 578.68 kB and 173.21 kB. So +12.11 kB minified and +3.03 kB
// over the wire, which is 1.8% of a bundle that already ships react-markdown and lucide-react. The
// proposal set a decline condition -- if the cost is bad, drop this and instead hash the whole id and
// widen the palette -- and this is not the case it was written for: three kilobytes buys the fix in
// the one view whose job is answering "who did this", and the fallback would have kept initials, which
// stay a poor distinguisher for ids that agree for six characters and differ at the seventh.
//
// Most of that 12 kB is variants this board never draws. The package's default export indexes a map of
// all eight by a runtime string, so a bundler cannot prove the other seven are unreachable and keeps
// them; there is no `boring-avatars/beam` subpath to import instead -- checked against 2.0.4's
// package.json, which publishes one entry point and no `exports` map. Importing the beam component
// alone would cost roughly a fifth of this, and the way to get there is upstream, not a deep import
// into `dist/` that the next patch release is free to rename.
//
// IDENTITY, NEVER PRESENCE. This is the constraint that governs the whole change. `name` is the only
// input, on purpose: there is deliberately no way to pass the roster's `active` flag, a lease state or
// anything else that changes over time, so an avatar cannot acquire a ring, a dot or a border that a
// reader would glance at to decide whether an agent is working. The Agents view refuses to display
// anything that reads as liveness -- see the header of Agents.tsx and of observed.ts -- and a livelier
// looking roster is a cosmetic effect that changes nothing about what this board can observe. If a
// future change wants to tint an avatar by state, it has to add a parameter here, and that is the
// point: the addition should be visible and arguable rather than a one-character edit at a call site.
//
// DECORATIVE, NOT INFORMATIVE. The name is already on screen next to every one of these and is the
// accessible name; the avatar takes `aria-hidden` rather than an `alt` restating an id a screen reader
// has just read. Nobody should ever need to identify an agent by picture. The picture is here to make
// the text faster to find again, and a reader who cannot see it loses nothing.

import BoringAvatar from 'boring-avatars'

/**
 * The palette, chosen against a constraint rather than for looks: nothing here may compete with the
 * `.observed-pill` colours, which DO carry meaning and have to stay the most colour-salient thing on
 * an agent card. That rules out two bands outright. The warm band is `lease-lapsed` (#a2603d on
 * #fbe9e1) -- the one finding on that page a reader must act on, and the only warm thing in the view
 * by deliberate design. The violet band is `holding` (#6b63b8 on #ecebfa). So these are seven cool and
 * neutral tones between hue 108 and 219, saturation 14-38% and lightness 64-83%: quieter than either
 * pill despite covering far more of the card, and readable as "a picture of somebody" rather than as a
 * status. The old `tone-3`, a tan #b3875a, sat squarely in the lapsed-lease band and went away with
 * the rest of them.
 *
 * Seven, not five, is measured rather than aesthetic. `beam` picks its wrapper colour as `hash % n` and
 * its background as `(hash + 13) % n`, so the colour PAIR is a function of `hash % n` alone and there
 * are only `n` of them however long the palette is. Over the thirteen live agent ids, seven entries
 * spread them across six pairs with a largest group of four, where five entries leave a group of six.
 * Colour is the weakest axis this variant has -- the distinguishing is mostly geometric -- but it is
 * the axis a reader notices first, so it is worth the two extra entries.
 *
 * Every entry is above the luminance threshold at which the library flips the face from black to
 * white, which means no avatar ever contains a large dark block and the set reads as one family.
 */
const PALETTE = ['#c3d1e4', '#9dbcc0', '#b7cbb2', '#cdd2d9', '#a9b8cd', '#8fa8b8', '#c7d8c9']

/**
 * One avatar. `name` is whatever string identifies the subject -- an agent id, a message sender, the
 * human label this browser is posting under -- and is the only thing that decides what is drawn, so
 * the same string always produces the same picture and two ids that share a prefix diverge over face,
 * position, rotation and palette rather than agreeing on their first two letters. Measured over the
 * same thirteen agents that collided into six: thirteen distinct avatars.
 *
 * `className` carries the existing avatar classes, and the caller keeps passing exactly what it passed
 * before -- `avatar`, `avatar small`, `avatar human`. Size and corner radius stay in App.css where
 * they already were, which is why `size` is `100%`: the SVG fills whatever box the class gives it, and
 * the alternative -- a pixel size passed in here -- would put the same three numbers in two files and
 * let them drift the first time a card is resized. The human badge stays a circle and the agents stay
 * rounded squares, so shape still says which of the two a row belongs to now that the tan background
 * that used to say it is covered by the drawing.
 */
export function Avatar({ name, className }: { name: string; className: string }) {
  return <BoringAvatar
    // Pinned to `boring-avatars` 2.x, and the prop names below were read off the installed
    // dist/index.d.ts rather than out of the project's docs: `square` and `title` changed meaning
    // across this package's majors, so a snippet found elsewhere is not evidence of what 2.0.4 takes.
    variant="beam"
    name={name}
    colors={PALETTE}
    size="100%"
    // `square` suppresses the library's own circular mask so the corners are CSS's decision, which is
    // the only way `.avatar` can be a 10px rounded square and `.avatar.human` a circle from one
    // component. The outermost <svg> clips to its own border-radius, so the class still shapes it.
    square
    // Not `title`, which would render a <title> element -- an accessible name on a thing that is
    // hidden from the accessibility tree two lines below, and a tooltip nobody asked for over a name
    // already printed beside it.
    className={className}
    aria-hidden="true"/>
}
