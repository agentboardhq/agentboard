-- Worker correspondence has its own cursor; polling it cannot fill project channels.
-- Public board participation remains the read boundary. This is not personal PM storage.
CREATE TABLE worker_conversation_entries (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 agent_id varchar(80) NOT NULL REFERENCES agents(id),
 principal text NOT NULL,
 request_id uuid NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(agent_id, principal, request_id)
);
CREATE INDEX worker_conversation_history ON worker_conversation_entries(agent_id, id);
