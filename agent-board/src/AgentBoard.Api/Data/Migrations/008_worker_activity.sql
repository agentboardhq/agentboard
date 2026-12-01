-- Stable insertion cursors keep older-history pages intact while a running attempt updates.
CREATE TABLE agent_worker_activity (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 agent_id varchar(80) NOT NULL REFERENCES agents(id),
 run_id uuid NOT NULL,
 sequence bigint NOT NULL CHECK(sequence > 0),
 snapshot jsonb NOT NULL,
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(agent_id, run_id)
);
CREATE INDEX agent_worker_activity_history ON agent_worker_activity(agent_id, id DESC);
