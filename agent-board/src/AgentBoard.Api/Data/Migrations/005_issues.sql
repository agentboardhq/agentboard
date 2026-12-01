-- Issues record problems and evidence independently of task execution and milestone acceptance.
CREATE TABLE issues (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 project_id varchar(64) NOT NULL REFERENCES projects(id),
 title varchar(200) NOT NULL CHECK(length(trim(title))>0),
 description text NOT NULL CHECK(length(trim(description)) BETWEEN 1 AND 16000),
 reproduction_steps text CHECK(length(reproduction_steps)<=8000),
 expected_behavior text CHECK(length(expected_behavior)<=8000),
 actual_behavior text CHECK(length(actual_behavior)<=8000),
 severity text NOT NULL DEFAULT 'medium' CHECK(severity IN ('low','medium','high','critical')),
 owner_id varchar(80) REFERENCES board_actors(id),
 status text NOT NULL DEFAULT 'reported' CHECK(status IN ('reported','triaged','investigating','resolved','verified','declined','duplicate')),
 resolution_note text CHECK(length(resolution_note)<=8000),
 duplicate_of_id bigint REFERENCES issues(id),
 resolved_at timestamptz,
 verified_at timestamptz,
 created_by text NOT NULL,
 client_issue_id uuid NOT NULL,
 version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(created_by,client_issue_id),
 CHECK((status='duplicate')=(duplicate_of_id IS NOT NULL)),
 CHECK(duplicate_of_id<>id),
 CHECK((status IN ('resolved','verified'))=(resolved_at IS NOT NULL)),
 CHECK((status='verified')=(verified_at IS NOT NULL)),
 CHECK(status NOT IN ('resolved','verified','declined','duplicate') OR (resolution_note IS NOT NULL AND length(trim(resolution_note))>0))
);
CREATE INDEX issues_project_status_id ON issues(project_id,status,id);
CREATE INDEX issues_duplicate_of ON issues(duplicate_of_id) WHERE duplicate_of_id IS NOT NULL;
CREATE TABLE issue_tasks (
 issue_id bigint NOT NULL REFERENCES issues(id),
 task_id bigint NOT NULL REFERENCES tasks(id),
 PRIMARY KEY(issue_id,task_id)
);
CREATE INDEX issue_tasks_task_id ON issue_tasks(task_id);
CREATE TABLE issue_milestones (
 issue_id bigint NOT NULL REFERENCES issues(id),
 milestone_id bigint NOT NULL REFERENCES milestones(id),
 PRIMARY KEY(issue_id,milestone_id)
);
CREATE INDEX issue_milestones_milestone_id ON issue_milestones(milestone_id);
CREATE TABLE issue_events (
 issue_id bigint NOT NULL REFERENCES issues(id),
 version integer NOT NULL,
 actor text NOT NULL,
 kind text NOT NULL,
 detail jsonb NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(issue_id,version)
);
