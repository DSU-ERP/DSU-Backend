-- Placement officers see every platform a student links (decided 2026-12-24).
-- The student portal no longer offers a sharing choice, so accounts linked
-- before this change must not stay hidden with no way to show them.
-- consented_at is left alone: where it is empty, the student never pressed
-- "share" and the account is visible because of this decision.
UPDATE student.platform_accounts SET visible=true,revision=revision+1,updated_at=now()
WHERE state='linked' AND NOT visible;

WITH shown AS (
  UPDATE student.skill_profiles p
  SET visibility='{"platforms":true,"projects":true,"activity":true,"summary":true}',
    consent_version=coalesce(p.consent_version,1),revision=p.revision+1,updated_at=now()
  WHERE EXISTS(SELECT 1 FROM student.platform_accounts a WHERE a.student_id=p.student_id AND a.state='linked')
    AND (p.consent_version IS NULL OR p.visibility<>'{"platforms":true,"projects":true,"activity":true,"summary":true}'::jsonb)
  RETURNING p.student_id)
INSERT INTO ranking.queue(student_id,reason) SELECT student_id,'manual' FROM shown ON CONFLICT(student_id) DO NOTHING;
