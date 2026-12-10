-- Planning is advisory; claim eligibility continues to use not_before alone.
ALTER TABLE tasks ADD COLUMN estimated_work_hours numeric
    CHECK (estimated_work_hours >= 0 AND estimated_work_hours <= 1000000);
ALTER TABLE tasks ADD COLUMN planned_start_at timestamptz;
-- Preserve the original create contract when a later planning edit changes its deadline.
ALTER TABLE tasks ADD COLUMN creation_planning jsonb;
UPDATE tasks SET creation_planning=jsonb_build_object(
    'dueAt',due_at,'plannedStartAt',NULL,'estimatedWorkHours',NULL);
ALTER TABLE tasks ALTER COLUMN creation_planning SET NOT NULL;
ALTER TABLE task_events DROP CONSTRAINT task_events_event_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_event_check CHECK (event IN (
    'created', 'claimed', 'reclaimed', 'heartbeat', 'completed', 'released',
    'cancelled', 'dep_added', 'dep_removed', 'paths_updated', 'priority_updated',
    'edited', 'assigned', 'unassigned', 'parent_changed', 'planning_updated'
));
