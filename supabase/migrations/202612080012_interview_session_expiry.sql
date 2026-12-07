-- Interview sessions whose time ran out stayed 'active' until the student
-- opened them again, so lists and stats left them out. The API now completes
-- them lazily (lists, stats, integrity, start, open); the sync worker also
-- sweeps them. Sessions are owner-only under RLS, so the worker reads the
-- expired ones through this function and completes each as its student (the
-- report is built by the API). Read-only; restricted to the sync worker.
CREATE FUNCTION student.expired_interview_sessions(p_limit integer DEFAULT 100)
RETURNS TABLE(session_id uuid, owner_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT student.sync_worker() THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE='Session expiry is restricted to the sync worker.';
  END IF;
  RETURN QUERY
  SELECT s.id, s.user_id FROM student.interview_sessions s
   WHERE s.status='active' AND s.expires_at<=now()
   ORDER BY s.expires_at
   LIMIT least(greatest(coalesce(p_limit,100),1),500);
END $$;
REVOKE ALL ON FUNCTION student.expired_interview_sessions(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION student.expired_interview_sessions(integer) TO dsu_api;
