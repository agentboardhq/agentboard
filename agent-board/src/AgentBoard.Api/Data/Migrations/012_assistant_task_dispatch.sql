-- An assignment event, not a mutable task version, identifies one dispatch. Heartbeats
-- and edits cannot replay work, and receipts survive host restarts and stopped turns.
ALTER TABLE assistant_turns ADD COLUMN task_id bigint REFERENCES tasks(id);
ALTER TABLE assistant_turns ADD COLUMN assignment_event_id bigint REFERENCES task_events(id);
CREATE UNIQUE INDEX assistant_assignment_once ON assistant_turns(task_id,assignment_event_id)
 WHERE assignment_event_id IS NOT NULL;
