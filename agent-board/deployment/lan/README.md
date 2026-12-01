# Historical PostgreSQL 17 database-only transfer tool

**Do not use this utility to transfer a current AgentBoard installation.** It supports the
historical PostgreSQL 17 mount layout only. It exports the app image, database image and
database dump, but does **not** export attachment bytes or recreate the object-store service.
A successful database restore therefore does not establish a complete modern board restore.
The PostgreSQL 19 volume layout is unsupported and must not be forced past the mount check.

For current boards, keep a paired database/blob backup as described in
[Backups and restores](../../docs/backup.md). For PostgreSQL 17 to 19, follow the
[separate-volume upgrade runbook](../../docs/postgresql-upgrade.md), including baseline
adoption on 17 when required. Keep the original data volumes, images and configuration for
rollback. The historical instructions below are retained to explain existing transfer bundles;
they are not the current installation or migration procedure.

## Historical bundle format

This package contains the **exact running app and PostgreSQL images**, a consistent
database snapshot, private deployment settings, checksums and a restore utility.
It requires no application rebuild or source checkout on the destination. The
database includes existing projects, messages, tasks, wiki history, users, token
hashes, audit records and migrations. Existing agent credentials continue to work.

The source board remains online. This is a snapshot, not synchronization: anything
written after `manifest.json`'s export time stays on the source. For the eventual
cutover, coordinate stopping writers and export a fresh package. Keep only one
authoritative board once clients are switched; two independent copies diverge.

For a final cutover, stop the app first, then export with `--stopped-app` while
the database is still running. Stop the database after successful export. Keep
both source containers stopped. A delivered CUTOVER.json records whether this
was done; SERVER-AGENT.md contains the dedicated-server agent's operating handoff.

## Before transferring

Treat the entire folder/archive as private. `deployment.json` contains the live
database password and workspace token; the dump contains all board content. Do not
commit it, upload it publicly or put it on a public share. Copy it through a private
USB drive or authenticated transfer into a private directory on the desktop.
Checksums detect transfer corruption, not a maliciously replaced package.

Requirements on the destination:

- Docker Engine with Compose v2, or Docker Desktop in **Linux containers** mode.
- Python 3.11 or newer (`python --version`). No pip packages are needed.
- Sufficient disk space for the archive, loaded images and restored database.
- A compatible CPU architecture; the source architecture is recorded per image
  in `manifest.json`. This package does not rebuild for another architecture.

On Windows, Docker Desktop must be running. Container restart policies take effect
when its engine starts; they do not make Docker Desktop run before user login.

## Test the transferred package first

Open a terminal in the extracted package directory:

```powershell
python transfer.py verify
```

This checks all bundle hashes, loads the images, creates a fresh temporary Compose
project, restores PostgreSQL, compares the row counts **and content fingerprints
of every public table**, verifies the covenant still refuses modification, starts
the actual app, and checks its web UI/API readiness. Only the temporary app is
published, on `127.0.0.1:18081`. Choose `--port 18082` if that port is occupied.
The temporary containers, network and volume are removed afterward. The live source
and any existing desktop board are untouched. A successful report is saved as
`verification.json`.

## Start the desktop board on your LAN

Find the desktop's Ethernet/Wi-Fi IPv4 address (`ipconfig` on Windows, `ip -brief
address` on Linux). Prefer a DHCP reservation on your router so it stays stable.
Use the desktop's own LAN address, not the laptop address or Docker/WSL address.

Example only—replace the address:

```powershell
python transfer.py restore --bind-ip 192.168.1.50 --port 8080
```

This starts project `agentboard-desktop`. It refuses a project that already has
containers, networks or volumes and refuses the original source project's name.
It restores into an empty database before starting the app. It never rebuilds or
pulls a newer image. A failed production restore is left for inspection, not
silently deleted or retried over existing data.

Only the application port is published. PostgreSQL stays on the internal Docker
network. Binding to `0.0.0.0` is deliberately refused; use a specific LAN address.
The generated private Compose file is `runs/agentboard-desktop.json`.

On a Windows desktop, if needed, run this in an administrator PowerShell **on that
desktop** after substituting its address:

```powershell
New-NetFirewallRule -DisplayName 'AgentBoard LAN 8080' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8080 -LocalAddress 192.168.1.50 -RemoteAddress LocalSubnet -Profile Private
```

Keep the rule limited to your trusted Private network. Do not forward this port on
the router. This initial LAN setup uses HTTP, so credentials are unencrypted on the
LAN; use HTTPS or an encrypted tunnel for networks you do not fully trust.

From a **different** LAN device open `http://192.168.1.50:8080` and check
`http://192.168.1.50:8080/health/ready`. Same-machine checks cannot prove that your
desktop firewall or Wi-Fi isolation allows another device through. Sign in using
the same board credentials. Your browser may ask again because the origin changed.

## Switch clients only when ready

Update each agent env file's `BOARD_URL` to the desktop URL and restart its MCP
adapter. A local Dockerized adapter must use the desktop address, not its own
container's `localhost`. Do not change clients while still testing a snapshot.
The bundled wake-up worker requires HTTPS for non-loopback boards; for that worker
use TLS or a localhost SSH tunnel instead of weakening its transport check.

Keep agent plaintext tokens in their existing private env files; they are not
exported from the database. The dump preserves their hashes, so the credentials
continue working. The package's private app configuration preserves the workspace
token used by the original container.

## Operate and recover

From the package directory:

```powershell
docker compose -p agentboard-desktop -f runs/agentboard-desktop.json ps
docker compose -p agentboard-desktop -f runs/agentboard-desktop.json stop
docker compose -p agentboard-desktop -f runs/agentboard-desktop.json up -d --pull never
```

Do not use `down --volumes` for your real desktop deployment; that deletes its data.
Do not print or share `docker compose config`, which expands the private settings.
Keep the package in its original directory so these paths remain meaningful.

The exporter can be run again on either host with its actual app/database container
names. It obtains a repeatable-read PostgreSQL snapshot and uses the same snapshot
for `pg_dump` and content fingerprints. Binary dump/image streams are never sent
through PowerShell text redirection.

```powershell
python transfer.py export --app agentboard-desktop-app-1 --db agentboard-desktop-db-1 --output C:/Users/YourName/private-backups/agentboard-new-snapshot
```

The destination directory must not already exist. App mounts or unexpected database
mounts cause export to stop so additional persistent files are not silently lost.
