-- Drives list: the company's industry and the CTC range actually offered to
-- the students selected in the drive (offered or accepted offers).
DO $$
DECLARE
  def text;
  old_part constant text := $a$    placement.officer_name(d.submitted_by) posted_by,$a$;
  new_part constant text := $a$    placement.officer_name(d.submitted_by) posted_by,
    c.industry,
    (SELECT min(o.package_lpa) FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id
      WHERE r.drive_id=d.id AND o.status IN ('offered','accepted')) selected_ctc_min,
    (SELECT max(o.package_lpa) FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id
      WHERE r.drive_id=d.id AND o.status IN ('offered','accepted')) selected_ctc_max,$a$;
BEGIN
  SELECT pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure) INTO def;
  def := replace(def, chr(13), '');  -- line endings differ between checkouts
  IF (length(def) - length(replace(def, old_part, ''))) / length(old_part) <> 1 THEN
    RAISE EXCEPTION 'dsu_placement_read posted_by column not found exactly once';
  END IF;
  EXECUTE replace(def, old_part, new_part);
END $$;
