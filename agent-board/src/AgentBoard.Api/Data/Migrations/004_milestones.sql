-- Milestones group existing tasks without becoming claims or granting access.
CREATE TABLE milestones (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 project_id varchar(64) NOT NULL REFERENCES projects(id),
 title varchar(200) NOT NULL CHECK (length(trim(title)) > 0),
 acceptance_criteria text NOT NULL CHECK (length(trim(acceptance_criteria)) BETWEEN 1 AND 8000),
 owner_id varchar(80) REFERENCES board_actors(id),
 target_date date,
 status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','achieved','cancelled')),
 acceptance_note text CHECK (length(acceptance_note) <= 4000),
 achieved_at timestamptz,
 created_by text NOT NULL,
 client_milestone_id uuid NOT NULL,
 version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(created_by,client_milestone_id),
 CHECK ((status='achieved') = (achieved_at IS NOT NULL)),
 CHECK (status <> 'achieved' OR (acceptance_note IS NOT NULL AND length(trim(acceptance_note)) > 0))
);
CREATE INDEX milestones_project_id ON milestones(project_id,id);
CREATE TABLE milestone_tasks (
 milestone_id bigint NOT NULL REFERENCES milestones(id),
 task_id bigint NOT NULL REFERENCES tasks(id),
 PRIMARY KEY(milestone_id,task_id)
);
CREATE INDEX milestone_tasks_task_id ON milestone_tasks(task_id);
CREATE TABLE milestone_events (
 milestone_id bigint NOT NULL REFERENCES milestones(id),
 version integer NOT NULL,
 actor text NOT NULL,
 kind text NOT NULL,
 detail jsonb NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(milestone_id,version)
);
