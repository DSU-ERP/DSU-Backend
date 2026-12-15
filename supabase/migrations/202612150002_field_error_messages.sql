-- Placement saves that break a column rule used to fail with one message for
-- everything: "Check the required fields, dates and numeric ranges." The
-- error now names the field and the rule, so the officer knows what to fix.

-- Turns a PostgreSQL constraint or input error into one plain sentence.
CREATE FUNCTION placement.field_problem(message text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  rel text := substring(message from 'relation "([^"]+)"');
  con text := substring(message from 'constraint "([^"]+)"');
  col text := substring(message from 'column "([^"]+)"');
  key text := coalesce(col, regexp_replace(coalesce(con, ''), '^[a-z]+_|_check[0-9]*$', '', 'g'));
BEGIN
  IF message LIKE 'invalid input syntax for type numeric%' OR message LIKE 'invalid input syntax for type integer%' THEN
    RETURN 'A number field has something that is not a number in it: ' || coalesce(substring(message from ': (.*)$'), '') || '.';
  ELSIF message LIKE 'invalid input syntax for type date%' OR message LIKE '%date/time field value out of range%' THEN
    RETURN 'One of the dates is not a valid date.';
  ELSIF message LIKE '%out of range%' THEN
    RETURN 'A number is too large.';
  END IF;
  IF rel = 'drives' THEN
    IF con = 'drives_check' THEN RETURN 'Registration deadline must be on or before the drive date.'; END IF;
    RETURN CASE key
      WHEN 'title' THEN 'Job role is required (up to 200 characters).'
      WHEN 'company_id' THEN 'Choose the company.'
      WHEN 'package_lpa' THEN 'Salary package (LPA) is required and must be between 0 and 10,000.'
      WHEN 'academic_year' THEN 'Choose the passing-out batch.'
      WHEN 'batch' THEN 'Choose the passing-out batch.'
      WHEN 'min_cgpa' THEN 'Minimum CGPA is required and must be between 0 and 10.'
      WHEN 'max_backlogs' THEN 'Maximum current backlogs is required and must be a whole number from 0 to 100.'
      WHEN 'min_attendance' THEN 'Minimum attendance must be between 0 and 100.'
      WHEN 'openings' THEN 'Openings must be a whole number from 1 to 100,000.'
      WHEN 'rounds' THEN 'Add at least one selection round (up to 20).'
      WHEN 'description' THEN 'Description is too long (up to 12,000 characters).'
      WHEN 'original_pdf_url' THEN 'Original drive PDF URL must be a full link starting with https://.'
      WHEN 'job_category' THEN 'Job category is too long (up to 100 characters).'
      WHEN 'status' THEN 'Choose a valid status.'
      ELSE 'Check ' || replace(key, '_', ' ') || '.'
    END;
  END IF;
  IF key <> '' THEN
    RETURN CASE WHEN col IS NOT NULL THEN initcap(replace(key, '_', ' ')) || ' is required.'
      ELSE 'Check ' || replace(key, '_', ' ') || '.' END;
  END IF;
  RETURN 'Check the required fields, dates and numeric ranges.';
END $$;
GRANT EXECUTE ON FUNCTION placement.field_problem(text) TO dsu_placement;

DO $$
DECLARE
  def text;
  old_part constant text := $a$ RAISE SQLSTATE 'PT400' USING MESSAGE='Check the required fields, dates and numeric ranges.';$a$;
  new_part constant text := $a$ RAISE SQLSTATE 'PT400' USING MESSAGE=placement.field_problem(SQLERRM);$a$;
BEGIN
  SELECT pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure) INTO def;
  def := replace(def, chr(13), '');  -- line endings differ between checkouts
  IF (length(def) - length(replace(def, old_part, ''))) / length(old_part) <> 1 THEN
    RAISE EXCEPTION 'dsu_placement_mutate field error message not found exactly once';
  END IF;
  EXECUTE replace(def, old_part, new_part);
END $$;
