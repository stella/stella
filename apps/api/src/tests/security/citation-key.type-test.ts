import { expectTypeOf } from "bun:test";

import type { caseLawCitations } from "@/api/db/schema";
import type { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";

type StoredKey = (typeof caseLawCitations.$inferSelect)["citationKey"];
type ParsedKey = ReturnType<typeof citationReferenceIdentity>["citationKey"];

expectTypeOf<StoredKey>().toExtend<ParsedKey>();
expectTypeOf<ParsedKey>().toExtend<StoredKey>();
expectTypeOf<string>().not.toExtend<StoredKey>();
