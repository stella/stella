SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Seed the eleven Austrian RIS case-law source rows (excluding Findok) and
-- the Italian Constitutional Court, switched off and closed to public
-- redistribution; any existing row is left untouched.
INSERT INTO "case_law_sources" ("id", "adapter_key", "name", "enabled", "sync_cursor", "config", "descriptor")
VALUES
  ('01a2d6bc-4ba4-77c7-8a3a-e67a7634d978', 'at-asylgh', 'Austrian Asylum Court (RIS AsylGH)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77c8-a310-b38545c4f2b6', 'at-bks', 'Austrian Federal Communications Senate (RIS BKS)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77c9-9604-e9827e6a79a8', 'at-bvwg', 'Austrian Federal Administrative Court (RIS BVwG)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77ca-873d-2060ec065fa0', 'at-courts', 'Austrian Courts (RIS Justiz)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77cb-8a6c-25cef42fea52', 'at-lvwg', 'Austrian State Administrative Courts (RIS LVwG)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77cc-8695-138446c2f98a', 'at-ubas', 'Austrian Federal Asylum Senate (RIS UBAS)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77cd-8703-d6db368fd40a', 'at-umse', 'Austrian Environmental Senate (RIS Umweltsenat)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77ce-af6d-9b513762bef8', 'at-uvs', 'Austrian Independent Administrative Senates (RIS UVS)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77cf-867f-93c38b13ccdf', 'at-verg', 'Austrian Procurement Review Bodies (RIS Verg)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77d0-ab24-b5a08753af74', 'at-vfgh', 'Austrian Constitutional Court (RIS VfGH)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77d1-80cc-7388567d34d8', 'at-vwgh', 'Austrian Administrative Court (RIS VwGH)', false, NULL, '{}'::jsonb, '{"license":"official-open-data","attribution":null,"allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb),
  ('01a2d6bc-4ba4-77d2-9b1e-5c0f7a3d46e8', 'it-constitutional', 'Italian Constitutional Court (Corte costituzionale)', false, NULL, '{}'::jsonb, '{"license":"cc-by-sa","attribution":"Corte costituzionale","allowsRedistribution":false,"allowsDerivedAi":false}'::jsonb)
ON CONFLICT DO NOTHING;
