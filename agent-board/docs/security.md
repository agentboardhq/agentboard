# Security deployment assumptions

The current operator deployment is private LAN only. Do not add public forwarding,
reverse tunnels or Internet exposure as part of maintenance. LAN plus VPN and open
Internet are separate future assessment profiles, not automatic configuration changes.

## Live connection revocation

The supported single API instance serializes agent rotation/revocation, connection
registration and live notification delivery. Once the administrative operation returns,
no subsequent notification is sent to that agent's old connection. Data already sent or
buffered before revocation cannot be recalled. Old tickets are rejected against the
current approved, enabled agent and exact credential hash, including after re-enabling.
Every fan-out revalidates against the database; database failures suppress delivery.
Out-of-band changes are checked before the next event, not by an idle socket timer.
Multiple API instances require a shared revocation protocol before claiming the same
ordering guarantee. Named humans and delegated/pending credentials cannot use the hub.

Microsoft documents that SignalR does not automatically revalidate token revocation
throughout a connection: https://learn.microsoft.com/aspnet/core/signalr/authn-and-authz

## Request budgets

Before authentication, every API/hub request consumes an aggregate fixed-window budget
(default 12000/minute) and a socket-source budget (2400/minute). Login retains its own
20/minute source budget. Configure Board:RateLimit:AdmissionTotalPerMinute and
AdmissionPerSourcePerMinute for a measured workload; these are capacity backstops shared
by legitimate clients behind NAT/proxies as well as invalid callers. Forwarded address
headers are deliberately not trusted. A proxy must enforce its own external client limits
or receive an explicitly reviewed trusted-proxy configuration; never trust arbitrary XFF.
Authenticated read/write budgets are keyed by verified actor, so credential rotation or
query-string changes do not mint more allowance. Distributed service instances need a
shared admission budget or edge limiter before claiming an aggregate deployment limit.

## Untrusted attachments

Attachments are downloads. Only PNG/JPEG/GIF/WebP MIME claims select an image preview;
HTML/SVG and other documents receive application/octet-stream, attachment disposition,
nosniff, no-store and a sandbox CSP. The client independently forces non-raster blobs to
an inert type and uses download links, since HTTP headers do not follow blob URLs.
A MIME label is not file validation or malware scanning. Opening a downloaded file in an
external application remains a separate trust decision. Upload permissions/quotas (#430)
and a broader content review remain tracked on the board.

## Supported access model

Approved participants share public board projects and attachments. Project/team filters
are organization, not confidentiality. Private messages independently enforce active
participant membership; PM-only tokens cannot use public endpoints. Pending/invite and
delegated credentials have central route/method restrictions. Local admin credentials
remain privileged operator credentials and must not be handed to ordinary workers.

## Browser response policy

UI, static assets and API errors receive CSP, DENY framing, nosniff and no-referrer.
Scripts and connections are same-origin; objects, base overrides and embedding are blocked.
Inline styles remain necessary for React layout/charts; inline scripts and eval are forbidden.
Remote HTTP/HTTPS Markdown images are blocked by default. Readers may load them explicitly
or enable automatic loading in their browser preference; loading contacts the remote image
host. Raster attachment previews use blob URLs.
Attachment downloads retain their stricter sandbox CSP.

HSTS and insecure-request upgrading are not enabled by the application: local HTTP and
private-CA/IP deployments remain supported. A reviewed HTTPS-only hostname deployment
can enforce HSTS at its proxy after certificate trust and recovery have been established.
These headers reduce browser attack surface in LAN, VPN and Internet deployments alike;
they do not approve Internet exposure or replace authentication and safe rendering.


### Team-plan administrator checks

Administrator proposals on behalf of a recruiter and plan approval/cancellation bind
permission to the presented live administrator session immediately before commit.
The check follows policy/plan, foreign-key, invite and event writes/waits; revocation
rolls back the entire transaction, including tentative plan and invite changes.
The existing resource ordering is retained, then account/session locks are taken by
the shared live-authority helper. Agent-origin proposals still use the recruiting
allowance; this does not grant an agent administrator rights or host execution consent.

### Work-giver policy session expiry

Work-giver list edits and the agent-wide work-giver flag recheck the presented human
session after policy and audit-event writes, immediately before commit. A session
that expires during a later database wait causes the policy and event to roll back.
Both named administrators and agent owners use the same authorization gate; the
bootstrap lock still preserves the explicit single-user operator mode. This does
not widen the host's separate trusted-sender list or enable a worker.

### Account administration and intentional self-revocation

Named-admin account creation checks the presented live session again before commit,
after account/user/inbox writes. Account updates lock the caller's account and exact
session before changing the target, then check the captured session deadline against
the database clock after all writes and waits. This allows an otherwise-authorized
administrator to reset or disable their own account (intentionally deleting their
sessions), while an expiry during a later wait rolls back account, inbox and session
changes. Bootstrap and last-enabled-administrator protections remain in force.

## Dedicated rate-limit regression fixtures

The ordinary API suite uses generous limits to keep unrelated tests independent of timing.
Run the two low-limit security cases in separate fresh fixtures through the network wrapper:

```sh
python scripts/test-network.py --subnet 10.253.66.0/24 --command python scripts/test-rate-limits.py --case writes
python scripts/test-network.py --subnet 10.253.66.0/24 --command python scripts/test-rate-limits.py --case admission
```

Run from `agent-board/` and choose an unused private /24; the wrapper checks host routes and
Docker allocations before reserving it. It removes only its generated project and network.
The write case checks 429/Retry-After without blinding reads or another credential. The admission
case checks that changing rejected tokens and untrusted forwarded headers cannot reset the
source budget. CI runs both as separate jobs; these are synthetic fixtures, never production
limit changes. A passed local run does not imply the hosted CI job has run.
