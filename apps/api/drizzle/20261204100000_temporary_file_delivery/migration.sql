SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- stella-migration-safety: reviewed drop-constraint - Replace this CHECK atomically with a superset of accepted kinds. Existing rows satisfy the new constraint.
ALTER TABLE "file_comparison_uploads"
  DROP CONSTRAINT "file_comparison_uploads_kind_check",
  ADD CONSTRAINT "file_comparison_uploads_kind_check"
    CHECK ("kind" IN ('input', 'redline', 'delivery')) NOT VALID;
