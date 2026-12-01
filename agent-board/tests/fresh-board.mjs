// The tests that need a board with NO named admin yet (#492), run against their own fresh board
// (FRESH_BOARD_URL, its own database) after the main suite -- see compose.test.yaml and the Dockerfile.
//
// Single-user mode lasts until a board's first named admin, and that switch happens once and never
// reverses. On the shared suite database it would end at whichever test first made an account, so these
// tests could not be correct there without depending on file order. Here the order is the point, and it is
// stated: first everything single-user mode guarantees, then the bootstrap that ends it and what follows.
// The upload setting of a never-touched fresh install comes first; it creates nothing (#671).
import './fresh-upload-policy.test.mjs'
import './sender-principal.test.mjs'
import './account-bootstrap.test.mjs'
