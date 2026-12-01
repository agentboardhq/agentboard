CREATE TABLE baseline_test_probe(id integer PRIMARY KEY);
INSERT INTO baseline_test_probe VALUES(1);
DO $$ BEGIN
 IF current_setting('agentboard.test_fail',true) = 'on' THEN
   RAISE EXCEPTION 'intentional migration rollback test';
 END IF;
END $$;
