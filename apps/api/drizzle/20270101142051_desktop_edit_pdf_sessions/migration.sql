SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - The replacement check accepts every previously permitted file type and adds PDF in the same statement. Online validation scans existing rows after deploy.
ALTER TABLE "desktop_edit_sessions"
  DROP CONSTRAINT "desktop_edit_sessions_file_type_check",
  ADD CONSTRAINT "desktop_edit_sessions_file_type_check"
    CHECK ("file_type" IN ('docx', 'xlsx', 'pptx', 'pdf')) NOT VALID;
