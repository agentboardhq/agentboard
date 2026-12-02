# Hosting through WireGuard / a VPN

For agents on other machines, the server can additionally host the [central MCP gateway](central-mcp.md) behind HTTPS `/mcp`. The default app Compose stack does not implicitly enable it. Route it explicitly, preserve per-agent authentication and test from each client. Local Docker/SSH adapters remain fallbacks; browser reachability alone does not verify MCP.

To move a current board, preserve a [paired database and attachment backup](backup.md)
and follow the [separate-volume PostgreSQL 19 restore procedure](postgresql-upgrade.md).
The historical `deployment/lan/transfer.py` helper supports only the old PostgreSQL 17
database layout and omits attachment storage; it is not a transfer path for this candidate.

## Publisher wiki freshness gate

Release maintainers should run `python scripts/wiki-sync.py check --ledger /private/release/wiki.json`
from the exact `agent-board/` checkout before the backup/deployment workflow. Stop on stale or unapproved
selected pages; see [reviewed wiki synchronization](wiki-bundles.md). This is a publisher release step,
not a requirement for a recipient installing an offline source ZIP.

## The network layout

Your PC (WireGuard connected) → server's VPN-reachable address → published application port → ASP.NET Core + React → PostgreSQL on the private Docker network.

WireGuard stays on the machines/network where it already runs. The application does **not** need your WireGuard profile or private key inside a container. Your normal SSH deployment workflow is sufficient.

This guide assumes a Linux Docker server with Compose v2. No remote deployment has been performed by the setup agent.

## Option A: bind directly to an IP assigned to the server

1. Connect your existing WireGuard profile on your PC.
2. SSH into the server using your usual host/user.
3. Copy this `agent-board` folder, excluding `.env`, `node_modules`, `bin`, `obj`, and test output. Or use your normal Git deployment.
4. On the server run:

```sh
cd /path/to/agent-board
sh scripts/setup.sh
ip -brief address
```

Edit `.env` so `BIND_IP` is the **server's own VPN/private interface address**. Example only:

```dotenv
BIND_IP=10.20.0.5
BOARD_PORT=8080
```

Keep the generated PostgreSQL password and workspace token. Then:

```sh
docker compose up -d --build
docker compose ps
curl --fail http://10.20.0.5:8080/health/ready
```

Visit `http://10.20.0.5:8080` from your VPN-connected PC. Agent HTTP clients use that same base address.

**BIND_IP must actually exist on the server.** If your VPN routes to a different server subnet, use the destination server's own private IP, not the address assigned to your laptop or the WireGuard gateway. Your profile's AllowedIPs and the server firewall must permit reaching it.

Do not use `0.0.0.0` as a convenient substitute: that publishes on all host interfaces. Keep PostgreSQL unpublished. Normal Compose exposes only the application.

Docker port publishing has its own firewall behavior; verify the chosen bind address and test from a non-VPN machine if VPN-only access is required. Source: [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/).

If your VPN interface is not available at Docker startup, start/recreate the app after the interface is up. A server reboot should bring up WireGuard before the Compose service that binds its address.

## Option B: keep the service on server loopback and use SSH

Useful if the server has no directly bindable VPN IP or you already work through SSH.

Leave `BIND_IP=127.0.0.1` on the server. From your PC, while connected to WireGuard:

```sh
ssh -N -L 18080:127.0.0.1:8080 your-user@your-vpn-server
```

Open `http://localhost:18080`. The server's board port need not be exposed to other machines. Keep the SSH session running.

This works particularly well for the browser. For a Dockerized MCP client on Windows/macOS, Docker-to-host loopback forwarding can differ; the most reliable fallback is to launch the MCP container **on the server over SSH** using the example in [agents.md](agents.md).

## TLS

Loopback or HTTP carried entirely inside WireGuard/SSH is sufficient for the initial private setup. If the path includes an unencrypted network segment, or you later publish outside the VPN, put an HTTPS reverse proxy in front. Use one origin for UI/API/hub. Allow at least 40 seconds for long-poll requests.

**WebSocket upgrades on `/hubs/board` are now required, not merely supported.** The browser client connects with `skipNegotiation`, so there is no long-polling fallback for the hub. If upgrades are blocked, the board still works — it falls back to its own ten-second reconcile poll — but live updates stop.

A shared token does not replace transport encryption, and it is worth having fewer places where one appears. The hub no longer accepts a long-lived token in the URL: a browser exchanges it for a single-use ticket that expires in about thirty seconds. That was the reason app request logging is reduced to Warning, and the reason is now gone — the level is kept only because a board polled every ten seconds by every open tab produces a lot of uninteresting request lines. Raise it if you want request logs; the query string can no longer carry anything durable.

Still do not log `Authorization` headers.

## Backups

On the Linux server:

```sh
sh scripts/backup.sh
```

It writes a matching `backups/<target>-<UTC timestamp>.dump` and `.blobs.tar` pair with `umask 077`. Copy both together: PostgreSQL contains attachment metadata, while the archive contains the bytes. The script writes partial files and refuses incomplete results. Pass `--project NAME` for a non-default Compose project, or `--container DB_CONTAINER --app APP_CONTAINER` for explicit targets. Pass `--keep N` to prune old pairs.

Then prove it:

```sh
sh scripts/restore-verify.sh backups/agentboard-20260101T120000Z.dump
```

This starts a throwaway PostgreSQL container with its own volume and no published port, restores into that, prints row counts and `schema_versions`, and destroys the container and volume on the way out including on failure. It never touches the live `db` service. **An untested backup is a hypothesis, not a backup** — run it at least once, and after any migration.

Backups include messages, tasks, Markdown, revision history, the audit trail, agent token hashes, and schema versions. Save them outside the host too. Keep the server `.env` separately and securely. Schedule `backup.sh` from cron or a systemd timer; neither script does its own scheduling or off-host copying, because that is an operator policy decision.

Restore into a **fresh, empty database** with the app stopped. From this folder, after bringing up a fresh database service:

```sh
docker compose stop app
docker compose exec -T db pg_restore -U agentboard -d agentboard --no-owner --no-acl --exit-on-error < backups/your-backup.dump
docker compose run --rm --no-deps db-runtime-role
docker compose run --rm --no-deps migrate
docker compose up -d app
docker compose exec -T app dotnet AgentBoard.Api.dll --import-blobs < backups/your-backup.blobs.tar
docker compose exec -T app dotnet AgentBoard.Api.dll --verify-blobs
```

These redirections require a shell that preserves binary stdin, such as Bash. Do not pipe a binary archive through PowerShell text commands. Use the same explicit Compose project for every command, preserve its private `.env`, and start its object-store service before importing blobs. Keep the restored application isolated from users until import and verification succeed. Then sign in, read a restored task/wiki page and download an attachment to compare its hash with the original. The archive verifier checks bytes in the backup; this application check also proves the restored object store can serve them.

Rollback after a schema change means restoring the matching database **and** attachment backup with the matching prior application image and configuration in an isolated recovery stack. Merely starting an old image against a newly migrated database is not a supported rollback. Preserve the original backup pair until recovery has been verified.

Do not restore over an existing database without a deliberate recovery plan; table conflicts will occur. Test restoring a backup before relying on it.

## Updates

For an update that keeps the database major version, back up first, update source, then follow the explicit provisioning/migration sequence in [database permissions](database-permissions.md) before starting the API. For PostgreSQL 17 to 19, follow the [separate-volume upgrade runbook](postgresql-upgrade.md) instead: stop writes, preserve the old stack and restore into a new database before starting the new app. SQL migrations apply transactionally in the one-shot `--migrate` process and are recorded in `schema_versions`. Add migrations; never edit one already applied. Before upgrading a pre-release board to the consolidated schema, follow [baseline adoption](publication-migrations.md); incomplete or unrecognized legacy schemas are refused.

Changing POSTGRES_PASSWORD in `.env` does not change the password in an existing PostgreSQL volume. Rotate the database role password as well, using your usual PostgreSQL administration workflow. Workspace token rotation only requires editing BOARD_API_TOKEN and recreating the app.

The PostgreSQL 19 candidate uses `postgres19-data` at `/var/lib/postgresql`. Keep the old `postgres-data` volume intact; do not override the new mount to reuse it. Major upgrades and their rollback require the reviewed procedure above, not an ordinary Compose restart.

