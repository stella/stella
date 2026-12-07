SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Czech ranks, rendered by `courtWeightJurisdictionSeedSql("CZE")`: the
-- competition and public procurement authority's decisions rank by the
-- instance the decision states, and one row for any instance ranks a
-- decision that states none. The court rows already seeded are unchanged.
UPDATE "case_law_court_weights" w
SET "tier" = v.tier, "tier_label" = v.tier_label, "weight" = v.weight
FROM (VALUES
  ('CZE', 'ústavní soud', NULL::varchar, 4, 'constitutional', 10),
  ('CZE', 'nejvyšší', NULL::varchar, 3, 'supreme', 8),
  ('CZE', 'vrchní soud|krajský soud|městský soud', NULL::varchar, 2, 'regional', 4),
  ('CZE', '^úřad pro ochranu hospodářské soutěže$', 'second', 1, 'authority-second-instance', 3),
  ('CZE', '^úřad pro ochranu hospodářské soutěže$', 'first', 1, 'authority-first-instance', 2),
  ('CZE', '^úřad pro ochranu hospodářské soutěže$', NULL::varchar, 1, 'authority-first-instance', 2)
) AS v ("country", "court_pattern", "instance", "tier", "tier_label", "weight")
WHERE w."country" = v.country AND w."court_pattern" = v.court_pattern AND w."instance" IS NOT DISTINCT FROM v.instance
  AND (w."tier", w."tier_label", w."weight") IS DISTINCT FROM (v.tier, v.tier_label, v.weight);
--> statement-breakpoint
-- stella-migration-safety: reviewed insert-select - the source relation is a 6-row VALUES list, not a table, so the statement is bounded and instant; rollback deletes the same (country, court_pattern, instance) keys
INSERT INTO "case_law_court_weights" ("id", "country", "court_pattern", "instance", "tier", "tier_label", "weight")
SELECT gen_random_uuid(), v.country, v.court_pattern, v.instance, v.tier, v.tier_label, v.weight
FROM (VALUES
  ('CZE', 'ústavní soud', NULL::varchar, 4, 'constitutional', 10),
  ('CZE', 'nejvyšší', NULL::varchar, 3, 'supreme', 8),
  ('CZE', 'vrchní soud|krajský soud|městský soud', NULL::varchar, 2, 'regional', 4),
  ('CZE', '^úřad pro ochranu hospodářské soutěže$', 'second', 1, 'authority-second-instance', 3),
  ('CZE', '^úřad pro ochranu hospodářské soutěže$', 'first', 1, 'authority-first-instance', 2),
  ('CZE', '^úřad pro ochranu hospodářské soutěže$', NULL::varchar, 1, 'authority-first-instance', 2)
) AS v ("country", "court_pattern", "instance", "tier", "tier_label", "weight")
WHERE NOT EXISTS (
  SELECT 1 FROM "case_law_court_weights" w
  WHERE w."country" = v.country AND w."court_pattern" = v.court_pattern AND w."instance" IS NOT DISTINCT FROM v.instance
);
