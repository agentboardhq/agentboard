-- Direct conversations are independent of the task listener's queues and receipts.
-- A host lease fences duplicate processes; a lost run is never silently dispatched twice.
CREATE TABLE assistant_hosts (
 agent_id varchar(80) PRIMARY KEY REFERENCES agents(id),
 instance_id uuid NOT NULL,
 profile jsonb NOT NULL,
 seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 version bigint NOT NULL DEFAULT 1
);
CREATE TABLE assistant_turns (
 id uuid PRIMARY KEY,
 agent_id varchar(80) NOT NULL REFERENCES assistant_hosts(agent_id),
 principal text NOT NULL,
 prompt text NOT NULL,
 state jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX assistant_turn_history ON assistant_turns(agent_id,created_at DESC);
CREATE UNIQUE INDEX assistant_one_active_turn ON assistant_turns(agent_id)
 WHERE state->>'status' IN ('queued','running','waiting');
CREATE TABLE assistant_controls (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 request_id uuid NOT NULL UNIQUE,
 turn_id uuid NOT NULL REFERENCES assistant_turns(id),
 principal text NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
