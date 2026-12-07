SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The organization keys of skills and style sets (agent_skills_id_org_uidx,
-- style_sets_id_org_uidx) are built concurrently by their online migration
-- entry in apps/api/src/db/online-migration-entries/. The online phase then
-- replaces the usage counts' single-column skill and style set references
-- with references that carry the organization (library_usage_items_skill_fk,
-- library_usage_items_style_set_fk), added NOT VALID and validated online.
