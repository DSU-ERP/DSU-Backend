-- Values from the placement cell's student sheets (batch, CGPA, backlogs, student
-- email and phone) are newer than the ERP export. While sheet_synced_at is set, a
-- student CSV import keeps those values and updates everything else. An operator
-- can hand them back to the ERP export with --replace-sheet-values, which clears it.
ALTER TABLE erp.students ADD COLUMN sheet_synced_at timestamptz;
COMMENT ON COLUMN erp.students.sheet_synced_at IS
  'Last placement-cell sheet import. While set, ERP CSV imports keep source_batch, cgpa, backlogs, email, phoneStudent1 and personalEmail.';
