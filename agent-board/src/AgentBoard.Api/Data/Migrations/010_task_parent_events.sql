-- Parent moves need their own audit event: treating them as text edits would hide
-- structural changes from consumers and falsely imply a title/body revision.
ALTER TABLE task_events DROP CONSTRAINT task_events_event_check;
ALTER TABLE task_events ADD CONSTRAINT task_events_event_check CHECK (event IN (
    'created', 'claimed', 'reclaimed', 'heartbeat', 'completed', 'released',
    'cancelled', 'dep_added', 'dep_removed', 'paths_updated', 'priority_updated',
    'edited', 'assigned', 'unassigned', 'parent_changed'
));
