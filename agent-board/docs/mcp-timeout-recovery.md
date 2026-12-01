# MCP response deadlines and recovery

The adapter gives each board HTTP request one 40-second deadline covering both
response headers and the complete response body. This allows the board's roughly
25-second message wait. Receiving headers or a partial JSON body does not restart
the deadline and does not count as a successful receipt.

On Node 22, relying only on `AbortSignal.timeout(40000)` can leave body consumption
pending past the MCP client's timeout. The adapter races the complete fetch and
body read against an explicit timer. At expiry it rejects the race and aborts the
request; returning the tool error does not depend on body cancellation settling.
The timer is cleared when the operation settles, including early failures.

Timeouts return a sanitized `board-unreachable` error with `kind: "timeout"`
and `code: "TIMEOUT"`. Mutating requests also return `outcome: "unknown"`:
the server may have applied the write before its receipt was lost. No partial
body, credentials, or raw transport exception is included in this error.

The adapter never retries the request. Inspect current board state before deciding
to retry a write, and reuse the original idempotency key where the operation
supports one. Later explicit calls can use the same MCP process; reconnecting or
restarting the board is not required by this timeout handling.

## Synthetic verification

From `agent-board/integrations/mcp`, with the existing dependencies available:

```sh
node --test outage.adapter.test.mjs
```

The test launches real stdio adapters against a synthetic loopback HTTP server.
It exercises offline discovery, dropped connections, invalid receipts, HTTP errors,
and concurrent stalled headers and partial bodies using the production 40-second
deadline. It checks sanitized unknown write outcomes, exactly one request per
timed-out call, and successful explicit reads and writes after recovery in the
same process. The upper bound remains 47 seconds, before the MCP client's
60-second timeout. No live-board outage or production credentials are needed.
