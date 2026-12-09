SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Czech courts by level: the regional row names the Municipal Court in Prague
-- alone, and the district courts, with the Municipal Court in Brno, rank as
-- other countries' district courts do. The regional key the earlier seed
-- wrote is replaced by its narrower one; literal identities and timestamps
-- keep fresh and upgraded catalogs aligned. The municipal courts' names accept
-- any whitespace between their words, NBSP included, as the Slovak rows do.
-- stella-migration-safety: reviewed delete-data - drops at most the one Czech regional key the narrower key below replaces, from the small seed registry; rollback needs no restore, since a release that predates this one reads the registry from the table and ranks with the narrower rows
DELETE FROM "case_law_court_weights"
WHERE "country" = 'CZE'
  AND "court_pattern" = 'vrchní soud|krajský soud|městský soud'
  AND "instance" IS NULL;--> statement-breakpoint
INSERT INTO "case_law_court_weights" ("id", "country", "court_pattern", "instance", "tier", "tier_label", "weight", "created_at")
VALUES
  ('14a2ea65-a100-4a96-b834-199edfac6b09', 'CZE', 'vrchní soud|krajský soud|městský[\s ]+soud[\s ]+v[\s ]+praze', NULL, 2, 'regional', 4, '2026-12-08T00:00:00Z'),
  ('d9a0ff8b-a0a9-4d19-a403-4b9f07fc97d4', 'CZE', 'okresní soud|obvodní soud|městský[\s ]+soud[\s ]+v[\s ]+brně', NULL, 1, 'district', 2, '2026-12-08T00:00:00Z')
ON CONFLICT DO NOTHING;
