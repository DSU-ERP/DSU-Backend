-- A retired ranking model must never be the current one (the model every
-- ranking read and recalculation uses). No data is changed: if a retired
-- model is current today, this migration stops with a clear message so a
-- person can choose which model should be current.
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM ranking.models WHERE current AND status='retired') THEN
    RAISE EXCEPTION 'A retired ranking model is current. Make an approved or experimental model current (or un-retire it) before running this migration.';
  END IF;
END $$;
ALTER TABLE ranking.models ADD CONSTRAINT models_retired_not_current CHECK (NOT (current AND status='retired'));
