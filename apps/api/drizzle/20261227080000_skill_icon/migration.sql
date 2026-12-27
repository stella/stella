SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- The icon a person picked for a skill, a name from a closed set. Null until
-- then: a skill stella brings shows its own sign, every other the common one.
ALTER TABLE "agent_skills" ADD COLUMN "icon" text;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_icon_check" CHECK ("agent_skills"."icon" IN ('contract', 'lease', 'property', 'negotiation', 'construction', 'insurance', 'consumer', 'procurement', 'transport', 'shipping', 'court', 'argument', 'evidence', 'hearing', 'arbitration', 'enforcement', 'criminal', 'accident', 'strategy', 'timeline', 'company', 'money', 'tax', 'merger', 'banking', 'investment', 'insolvency', 'trademark', 'invention', 'advertising', 'employment', 'family', 'inheritance', 'notary', 'immigration', 'health', 'education', 'sport', 'privacy', 'technology', 'environment', 'planning', 'energy', 'security', 'media', 'medicine', 'agriculture', 'aviation', 'letter', 'summary', 'checklist', 'compare', 'risk', 'research', 'deadline', 'translation', 'calculation', 'meeting', 'redaction', 'presentation', 'cap')) NOT VALID;
