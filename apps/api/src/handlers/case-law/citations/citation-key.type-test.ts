import { expectTypeOf } from "bun:test";

import type { caseLawCitations } from "@/api/db/schema";
import type { CitationKeyMarker } from "@/api/handlers/case-law/citations/decision-references";

type StoredKey = NonNullable<typeof caseLawCitations.$inferSelect.citationKey>;
type InsertKey = NonNullable<typeof caseLawCitations.$inferInsert.citationKey>;

expectTypeOf<StoredKey>().toExtend<CitationKeyMarker>();
expectTypeOf<InsertKey>().toEqualTypeOf<StoredKey>();
expectTypeOf<string>().not.toExtend<InsertKey>();
