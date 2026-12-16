import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-corpus-address-holds-created-idx",
  introducedBy: "20261216112918_corpus_address_hold_reports",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "corpus_address_holds_created_idx" ON public."corpus_address_holds" USING btree ("created_at", "address")',
      definitionBody:
        "ON public.corpus_address_holds USING btree (created_at, address)",
      introducedBy: "20261216112918_corpus_address_hold_reports",
      isUnique: false,
      name: "corpus_address_holds_created_idx",
      tableName: "corpus_address_holds",
    },
  ],
} satisfies OnlineMigrationEntry;
