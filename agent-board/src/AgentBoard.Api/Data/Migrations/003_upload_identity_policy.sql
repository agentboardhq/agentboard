-- Per-identity upload policy (#430), beneath the board-wide switch of #671. A principal with no row, or with
-- 'inherit', takes the board's answer; 'deny' refuses its uploads even while the board allows them; 'allow'
-- is recorded but changes nothing while the switch is the only default, so that a later default-deny for
-- identities needs no migration. The board-wide 'disabled' always wins. Additive: every existing board
-- starts with no rows, so nobody's uploads change until an administrator writes one.
--
-- A return to inheriting keeps the row rather than deleting it: the version is the optimistic-concurrency
-- token, and a deleted row would restart at 0, letting a stale writer's expectedVersion match again.
CREATE TABLE upload_identity_policy (
    principal varchar(120) PRIMARY KEY
        CHECK (principal ~ '^(agent:[a-z0-9][a-z0-9-]{0,79}|human:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
    mode text NOT NULL CHECK (mode IN ('inherit', 'allow', 'deny')),
    version bigint NOT NULL CHECK (version > 0),
    updated_by text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE upload_identity_policy_changes (
    principal varchar(120) NOT NULL,
    version bigint NOT NULL,
    previous_mode text NOT NULL CHECK (previous_mode IN ('inherit', 'allow', 'deny')),
    mode text NOT NULL CHECK (mode IN ('inherit', 'allow', 'deny')),
    changed_by text NOT NULL,
    changed_at timestamptz NOT NULL,
    PRIMARY KEY (principal, version)
);
