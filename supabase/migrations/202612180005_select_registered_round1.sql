-- Round 1 "Select all registered students": every registered student awaiting
-- round 1 is told they are selected to take it (with the slot when one is set).
-- Each student is told once; students who register later can be selected with
-- the same button. Channel follows the drive's "Notify students by" setting.

CREATE TABLE IF NOT EXISTS placement.round1_selected (
  registration_id uuid PRIMARY KEY REFERENCES placement.registrations(id) ON DELETE CASCADE,
  selected_by uuid,
  selected_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE placement.round1_selected ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON placement.round1_selected TO dsu_api;

-- Registered students awaiting round 1 (no round 1 result yet).
CREATE OR REPLACE FUNCTION placement.round1_waiting(target uuid) RETURNS TABLE(registration_id uuid, student_id uuid, selected boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT r.id, r.student_id, EXISTS (SELECT 1 FROM placement.round1_selected s WHERE s.registration_id = r.id)
  FROM placement.registrations r
  WHERE r.drive_id = target AND r.status IN ('registered','in-progress') AND r.current_round = 1
    AND NOT EXISTS (SELECT 1 FROM placement.round_results rr WHERE rr.registration_id = r.id AND rr.round_number = 1)
$$;
REVOKE ALL ON FUNCTION placement.round1_waiting(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.round1_waiting(uuid) TO dsu_api, dsu_placement;

CREATE OR REPLACE FUNCTION placement.select_registered_round1(target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor uuid := placement.assert_officer(); d record; slot placement.round_schedules; w record; n integer := 0; body text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT dr.*, c.name AS company INTO d FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = target;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Drive not found.'; END IF;
  IF NOT d.published THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Publish the drive first.', HINT = 'DRAFT_DRIVE';
  END IF;
  IF d.status IN ('cancelled','completed') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is ' || d.status || '.';
  END IF;
  SELECT * INTO slot FROM placement.round_schedules WHERE drive_id = target AND round_number = 1;
  body := 'You are selected to take ' || d.rounds[1] || ' for this drive. '
    || CASE WHEN slot.id IS NULL THEN 'The placement office will share the date and venue.'
            ELSE 'It is on ' || placement.round_slot_text(slot) || '.' END;
  FOR w IN SELECT * FROM placement.round1_waiting(target) x WHERE NOT x.selected LOOP
    INSERT INTO placement.round1_selected(registration_id, selected_by) VALUES (w.registration_id, actor);
    PERFORM erp.notify_student(w.student_id, left('Selected for ' || d.rounds[1] || ': ' || d.company || ', ' || d.title, 200),
      body, '/student/placement?drive=' || target);
    n := n + 1;
  END LOOP;
  INSERT INTO placement.events(actor_id, action, drive_id, details)
  VALUES (actor, 'round1.select_registered', target, jsonb_build_object('selected', n));
  RETURN jsonb_build_object('selected', n);
END $$;
REVOKE ALL ON FUNCTION placement.select_registered_round1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.select_registered_round1(uuid) TO dsu_api;

-- The round plan says how many round 1 students are still to be selected.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('placement.round_plan(uuid)'::regprocedure), chr(13), '');
  a text := $a$      'published', d.published,$a$;
  b text := $b$      'published', d.published,
      'registeredWaiting', CASE WHEN n = 1 THEN (SELECT count(*) FROM placement.round1_waiting(d.id) w WHERE NOT w.selected) ELSE 0 END,
      'registeredSelected', CASE WHEN n = 1 THEN (SELECT count(*) FROM placement.round1_waiting(d.id) w WHERE w.selected) ELSE 0 END,$b$;
BEGIN
  IF (length(definition) - length(replace(definition, a, ''))) / length(a) <> 1 THEN
    RAISE EXCEPTION 'Expected text was not found exactly once in round_plan';
  END IF;
  EXECUTE replace(definition, a, b);
END $migration$;
