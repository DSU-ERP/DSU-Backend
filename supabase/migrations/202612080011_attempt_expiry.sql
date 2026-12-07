-- A test attempt whose time has run out is submitted with the answers it saved,
-- exactly as the time-up submit does (submitted_at is the deadline). Until now
-- nothing submitted it: an expired attempt stayed 'active', kept the one-active
-- slot, was resumed by start and showed as active to officers.
--
-- One transition used by every path that can meet an expired attempt: start,
-- opening the attempt, the officer results and the worker sweep. Grading
-- follows in the API (the same evaluation a submit runs).
--
-- Students expire only their own attempts; officers and the sync worker any.
-- Idempotent: only active attempts past expires_at change, and rows another
-- transaction is submitting right now are skipped (it finishes them).
CREATE FUNCTION student.expire_attempts(
  p_user uuid DEFAULT NULL,
  p_assessment uuid DEFAULT NULL,
  p_attempt uuid DEFAULT NULL,
  p_limit integer DEFAULT 100
) RETURNS TABLE(attempt_id uuid, attempt_user uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT student.sync_worker() AND NOT student.is_officer() THEN
    IF erp.actor_id() IS NULL THEN RETURN; END IF;
    p_user := erp.actor_id();
  END IF;
  RETURN QUERY
  UPDATE student.attempts a
     SET status='submitted', submitted_at=a.expires_at, revision=a.revision+1
   WHERE a.id IN (
     SELECT x.id FROM student.attempts x
      WHERE x.status='active' AND x.expires_at<=now()
        AND (p_user IS NULL OR x.user_id=p_user)
        AND (p_assessment IS NULL OR x.assessment_id=p_assessment)
        AND (p_attempt IS NULL OR x.id=p_attempt)
      ORDER BY x.expires_at
      LIMIT least(greatest(coalesce(p_limit,100),1),500)
      FOR UPDATE SKIP LOCKED)
     AND a.status='active'
  RETURNING a.id, a.user_id;
END $$;
REVOKE ALL ON FUNCTION student.expire_attempts(uuid,uuid,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION student.expire_attempts(uuid,uuid,uuid,integer) TO dsu_api;
