# Container limits for the local alpha

The normal Compose stack and its API regression stack disable privilege gains on
exec and drop Docker's default Linux capabilities. PostgreSQL initialization keeps
only `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` and `SETUID`: its entrypoint must
prepare an empty data volume and switch to the database user. The database server
then runs as `postgres`, without effective capabilities. SeaweedFS similarly keeps
`CHOWN`, `DAC_OVERRIDE`, `SETGID` and `SETUID` while its upstream entrypoint repairs
data-volume ownership and uses `su-exec` to become `seaweed`; its serving process
also retains no effective capabilities. Starting that entrypoint with no capabilities
fails at its required group transition. The API runs as its image's unprivileged user
and requires no added capabilities.

These are runtime settings, not properties that a Dockerfile can impose on every
future `docker run`. They do not make a container a safe arbitrary-code sandbox,
remove vulnerable library code or authorize a public deployment. Default seccomp
and ordinary private namespaces remain in use; never replace them with privileged,
host-network, host-PID or unconfined options to resolve a failing setup.

## Resource bounds

Memory and PID/thread limits contain runaway processing. They are ceilings rather
than reservations or a production capacity estimate:

| Service | Memory default | PID/thread default | Operator variables |
| --- | --- | --- | --- |
| PostgreSQL | 1024 MiB | 256 | `BOARD_DB_MEMORY_LIMIT`, `BOARD_DB_PIDS_LIMIT` |
| API | 1536 MiB | 512 | `BOARD_APP_MEMORY_LIMIT`, `BOARD_APP_PIDS_LIMIT` |
| SeaweedFS | 1024 MiB | 256 | `BOARD_BLOBS_MEMORY_LIMIT`, `BOARD_BLOBS_PIDS_LIMIT` |

Set these variables in the private Compose `.env` before a deliberate deployment.
Use Docker byte quantities such as `2048m` and positive integer PID limits. Zero or
unlimited settings discard this part of the alpha profile. An exhausted bound can
make an operation fail or kill a container; inspect OOM state, measure the workload
and raise its positive bound deliberately instead of disabling protections. These
settings do not limit disk growth or provide per-user fairness. Keep the existing
application quotas, log rotation and verified paired backups.

The independent `scripts/restore-verify.sh` scratch database uses the same database
capabilities, no-new-privileges and default bounds. For a larger backup, export the
two database limit variables into the shell running that script; it does not read
Compose `.env`. It still creates only an isolated scratch volume with no network.

## MCP adapters started separately

The MCP image's `USER node` is preserved, but the normal host launcher is not the
application Compose stack. A separately managed Docker launcher can apply:

```text
--security-opt no-new-privileges:true --cap-drop ALL --memory 512m --pids-limit 128
```

Retain the launcher's existing stdio/network, token env-file, trusted-CA and any
explicitly authorized upload mounts. Do not copy credentials into command arguments.
Evaluate these flags in the isolated candidate rehearsal; this document does
not claim they are installed in an existing host plugin or enforce them on unrelated
launcher configurations. Optional host mounts need their own review and are outside
the mount-free rehearsal verifier's profile.

A plugin using the central HTTP gateway does not launch a local adapter container;
check that gateway's Compose settings and actual cgroups instead. Retain stricter
existing limits when they already pass the workload. For a persistent local adapter,
`docker update --memory 512m --memory-swap 1g --pids-limit 128 CONTAINER` applies
resource bounds without restarting its connections. It cannot retroactively set
no-new-privileges or capability drops; those require a separately planned recreation.
Also preserve the bounds in the configuration used to create its replacement.

Validate saved launcher argument arrays separately from runtime settings. A dormant
launcher has not been exercised just because its JSON or TOML parses. In particular,
a successful MCP initialization and tool listing do not prove the adapter can reach
the board: include a read-only identity call through the intended network route.

## Verify the actual runtime

Use [the network and disk preflight](testing.md) and a new disposable project. Run
the fresh-install and populated database/blob restore workflows before checking
the actual running containers:

```text
python tests/hardening/verify.py --project EXACT_REHEARSAL_PROJECT
```

For `compose.test.yaml`, add `--fresh` to inspect its second empty board as well.
An independently started, mount-free MCP container can be included with
`--mcp-container EXACT_CONTAINER_NAME`. The verifier only reads Docker and process
state: it checks the applied daemon settings, kernel no-new-privileges, effective
capabilities, service identities, actual cgroup memory/PID bounds and private or
loopback port bindings. It refuses missing or ambiguous service containers and
never creates, restarts or removes anything.

A passing settings check is not a compatibility test. Also verify login, task/wiki
persistence, attachments, adapter calls, fresh initialization, backup/restore and
restart on those exact settings. Keep the resulting image IDs and logs with the
release evidence. Removing capabilities that initialization actually needs can
fail on an empty volume even if an existing populated database starts successfully.

Reference: [Docker Compose container settings](https://docs.docker.com/reference/compose-file/container-spec/).
