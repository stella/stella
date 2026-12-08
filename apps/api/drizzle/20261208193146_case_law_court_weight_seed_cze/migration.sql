SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The competition and public procurement authority's ranks: a decision ranks
-- by the instance it states, and the row for any instance ranks one that
-- states none. Rows already seeded are preserved; literal identities and
-- timestamps keep fresh and upgraded catalogs aligned.
INSERT INTO "case_law_court_weights" ("id", "country", "court_pattern", "instance", "tier", "tier_label", "weight", "created_at")
VALUES
  ('9936150f-0973-41da-bc7a-a223478107cf', 'CZE', '^úřad pro ochranu hospodářské soutěže$', 'second', 1, 'authority-second-instance', 3, '2026-12-07T00:00:00Z'),
  ('8edb42f1-4a90-4901-bfc3-4a0e01e3df34', 'CZE', '^úřad pro ochranu hospodářské soutěže$', 'first', 1, 'authority-first-instance', 2, '2026-12-07T00:00:00Z'),
  ('b61e89ad-f13f-4856-abdc-af48815b64cb', 'CZE', '^úřad pro ochranu hospodářské soutěže$', NULL, 1, 'authority-first-instance', 2, '2026-12-07T00:00:00Z')
ON CONFLICT DO NOTHING;
