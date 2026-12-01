-- Keep one bounded host-reported summary per agent, never provider credentials or raw account data.
CREATE TABLE agent_worker_usage (
 agent_id varchar(80) PRIMARY KEY REFERENCES agents(id),
 snapshot jsonb NOT NULL,
 observed_at timestamptz NOT NULL,
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(jsonb_typeof(snapshot)='object')
);
