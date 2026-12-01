ALTER TABLE projects ADD COLUMN teams_version bigint NOT NULL DEFAULT 0;
CREATE TABLE project_teams (
    project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    PRIMARY KEY (project_id, team_id)
);
CREATE INDEX project_teams_team ON project_teams(team_id);
