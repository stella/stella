SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE agent_skill_proposals ADD COLUMN law_signal_id uuid, ADD COLUMN law_country varchar(3), ADD COLUMN publish_at date;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - widen the status and decision checks atomically. Drain schedules and resolve stale rows before restoring the former checks.
ALTER TABLE agent_skill_proposals
 DROP CONSTRAINT agent_skill_proposals_status_check,
 DROP CONSTRAINT agent_skill_proposals_decision_timing_check,
 ADD CONSTRAINT agent_skill_proposals_status_check CHECK (status IN ('draft','proposed','accepted','rejected','scheduled','stale')) NOT VALID,
 ADD CONSTRAINT agent_skill_proposals_decision_timing_check CHECK ((status IN ('accepted','rejected','scheduled','stale')) = (decided_at IS NOT NULL)) NOT VALID,
 ADD CONSTRAINT agent_skill_proposals_law_check CHECK ((law_signal_id IS NULL) = (law_country IS NULL) AND (publish_at IS NULL OR law_signal_id IS NOT NULL) AND (status NOT IN ('scheduled','stale') OR publish_at IS NOT NULL)) NOT VALID,
 ADD CONSTRAINT agent_skill_proposals_law_signal_fk FOREIGN KEY (law_signal_id,organization_id) REFERENCES signals(id,organization_id) NOT VALID;--> statement-breakpoint

CREATE TABLE agent_skill_law_jobs (
 signal_id uuid PRIMARY KEY,
 organization_id varchar(128) NOT NULL,
 skill_id uuid NOT NULL,
 citation_id uuid NOT NULL,
 proposal_id uuid REFERENCES agent_skill_proposals(id) ON DELETE CASCADE,
 run_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0,
 CONSTRAINT agent_skill_law_jobs_signal_fk FOREIGN KEY (signal_id,organization_id) REFERENCES signals(id,organization_id) ON DELETE CASCADE,
 CONSTRAINT agent_skill_law_jobs_skill_fk FOREIGN KEY (skill_id,organization_id) REFERENCES agent_skills(id,organization_id) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX agent_skill_law_jobs_due_idx ON agent_skill_law_jobs (run_at,signal_id);--> statement-breakpoint
CREATE INDEX agent_skill_law_jobs_skill_idx ON agent_skill_law_jobs (skill_id,organization_id);--> statement-breakpoint
CREATE INDEX agent_skill_law_jobs_proposal_idx ON agent_skill_law_jobs (proposal_id);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE agent_skill_law_jobs FROM stella;--> statement-breakpoint
ALTER TABLE agent_skill_law_jobs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_skill_law_jobs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_skill_law_jobs_owner ON agent_skill_law_jobs FOR ALL TO PUBLIC
 USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_jobs'::regclass))
 WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_jobs'::regclass));
