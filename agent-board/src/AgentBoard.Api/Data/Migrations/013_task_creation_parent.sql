-- A reparented task must still accept its original create retry. Keep this input
-- separately instead of deriving it from mutable hierarchy or retained audit rows.
-- Before this migration the API cannot move tasks, so parent_id is the original.
ALTER TABLE tasks ADD COLUMN creation_parent_id bigint;
UPDATE tasks SET creation_parent_id = parent_id;
