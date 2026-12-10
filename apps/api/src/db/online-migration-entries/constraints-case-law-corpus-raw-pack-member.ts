import type { OnlineConstraintValidation } from "../online-ddl";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export const RAW_PACK_KIND_MIGRATION =
  "20261210190014_case_law_corpus_raw_pack_member";

export const rawPackKindConstraint = {
  tableName: "case_law_corpus_pack_refs",
  constraintName: "case_law_corpus_pack_refs_kind_values",
} as const satisfies OnlineConstraintValidation;

export default {
  id: "constraints-case-law-corpus-raw-pack-member",
  introducedBy: RAW_PACK_KIND_MIGRATION,
  lifecycle: "pending",
  type: "constraints",
  values: [rawPackKindConstraint],
} satisfies OnlineMigrationEntry;
