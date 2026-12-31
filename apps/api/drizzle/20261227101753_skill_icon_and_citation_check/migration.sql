SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Existing skills have no chosen icon or dated check. The online phase
-- validates the icon constraint after this transaction releases its locks.
ALTER TABLE "agent_skills" ADD COLUMN "icon" text;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD COLUMN "citations_checked_build_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD COLUMN "citations_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD COLUMN "citations_checked_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "skill_builds" ADD COLUMN "check_basis" varchar(64);--> statement-breakpoint
ALTER TABLE "skill_builds" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_icon_check" CHECK ("icon" IN ('contract', 'lease', 'property', 'negotiation', 'construction', 'insurance', 'consumer', 'procurement', 'transport', 'shipping', 'court', 'argument', 'evidence', 'hearing', 'arbitration', 'enforcement', 'criminal', 'accident', 'strategy', 'timeline', 'company', 'money', 'tax', 'merger', 'banking', 'investment', 'insolvency', 'trademark', 'invention', 'advertising', 'employment', 'family', 'inheritance', 'notary', 'immigration', 'health', 'education', 'sport', 'privacy', 'technology', 'environment', 'planning', 'energy', 'security', 'media', 'medicine', 'agriculture', 'aviation', 'letter', 'summary', 'checklist', 'compare', 'risk', 'research', 'deadline', 'translation', 'calculation', 'meeting', 'redaction', 'presentation', 'cap')) NOT VALID;
