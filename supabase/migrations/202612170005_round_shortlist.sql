-- Officers apply a company's shortlist to a round: the listed USNs cleared it,
-- and the rest of the students awaiting it are marked not shortlisted, absent,
-- or left pending. This function only matches the list (a preview); the API
-- then records the results through the usual round.record action, so every
-- rule and notice is the same as recording them by hand.
CREATE FUNCTION placement.shortlist_match(target uuid, round_no integer, usns text[]) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE d placement.drives; wanted text[];
BEGIN
  PERFORM placement.assert_officer();
  SELECT * INTO d FROM placement.drives WHERE id = target;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Drive not found.'; END IF;
  IF round_no IS NULL OR round_no NOT BETWEEN 1 AND cardinality(d.rounds) THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose a round of this drive.';
  END IF;
  wanted := ARRAY(SELECT DISTINCT upper(btrim(u)) FROM unnest(usns) u WHERE btrim(u) <> '');
  RETURN (
    WITH regs AS (
      SELECT r.id, upper(s.enrollment_no) AS usn, r.status, r.current_round,
             (r.current_round = round_no AND r.status IN ('registered','in-progress')) AS awaiting
        FROM placement.registrations r JOIN erp.students s ON s.id = r.student_id
       WHERE r.drive_id = target
    )
    SELECT jsonb_build_object(
      'round', round_no, 'name', d.rounds[round_no],
      'pass', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'usn', usn) ORDER BY usn) FROM regs WHERE awaiting AND usn = ANY (wanted)), '[]'),
      'rest', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'usn', usn) ORDER BY usn) FROM regs WHERE awaiting AND NOT usn = ANY (wanted)), '[]'),
      'notAwaiting', coalesce((SELECT jsonb_agg(jsonb_build_object('usn', usn, 'status', status, 'round', current_round) ORDER BY usn)
                                 FROM regs WHERE NOT awaiting AND usn = ANY (wanted)), '[]'),
      'unknown', coalesce((SELECT jsonb_agg(w ORDER BY w) FROM unnest(wanted) w WHERE NOT EXISTS (SELECT 1 FROM regs WHERE regs.usn = w)), '[]'))
  );
END $$;
REVOKE ALL ON FUNCTION placement.shortlist_match(uuid, integer, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.shortlist_match(uuid, integer, text[]) TO dsu_api;
