-- Participation has its own revision: lease heartbeats and team membership changes must
-- not invalidate a reviewed selection. Missing rows represent the empty version 1 document.
CREATE TABLE task_participation (
    task_id bigint PRIMARY KEY REFERENCES tasks(id),
    version integer NOT NULL CHECK (version > 1),
    lead_actor_id varchar(80) REFERENCES board_actors(id),
    -- Creation retries compare the initial request, not later participant edits or team expansion.
    creation_selection jsonb
);
CREATE TABLE task_participant_actors (
    task_id bigint NOT NULL REFERENCES task_participation(task_id),
    actor_id varchar(80) NOT NULL REFERENCES board_actors(id),
    PRIMARY KEY(task_id,actor_id)
);
CREATE INDEX task_participant_actors_actor ON task_participant_actors(actor_id,task_id);
CREATE TABLE task_participant_teams (
    task_id bigint NOT NULL REFERENCES task_participation(task_id),
    team_id varchar(64) NOT NULL REFERENCES teams(id),
    PRIMARY KEY(task_id,team_id)
);
CREATE INDEX task_participant_teams_team ON task_participant_teams(team_id,task_id);
-- Deferred so an atomic replacement can remove an old lead and select a new one.
ALTER TABLE task_participation ADD CONSTRAINT task_participation_explicit_lead
    FOREIGN KEY(task_id,lead_actor_id) REFERENCES task_participant_actors(task_id,actor_id)
    DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE task_participation_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    task_id bigint NOT NULL REFERENCES tasks(id),
    version integer NOT NULL CHECK (version > 1),
    principal varchar(120) NOT NULL,
    previous jsonb NOT NULL,
    current jsonb NOT NULL,
    reason varchar(1000) NOT NULL CHECK (length(trim(reason)) > 0),
    meta jsonb CHECK (meta IS NULL OR (jsonb_typeof(meta)='object' AND length(meta::text)<=8192)),
    occurred_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(task_id,version)
);

-- Notices are views of participation history, not work messages or dispatch epochs. A personal
-- receipt acknowledges that event only; team membership is resolved when the inbox is read.
CREATE TABLE task_participation_receipts (
    event_id bigint NOT NULL REFERENCES task_participation_events(id),
    actor_id varchar(80) NOT NULL REFERENCES board_actors(id),
    acknowledged_at timestamptz NOT NULL DEFAULT now(),
    meta jsonb CHECK (meta IS NULL OR (jsonb_typeof(meta)='object' AND length(meta::text)<=8192)),
    PRIMARY KEY(event_id,actor_id)
);
