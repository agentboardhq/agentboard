-- One bounded lifecycle observation per identity; no host paths, logs or control credentials.
CREATE TABLE agent_worker_status (
 agent_id varchar(80) PRIMARY KEY REFERENCES agents(id),
 snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object'),
 observed_at timestamptz NOT NULL,
 received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
