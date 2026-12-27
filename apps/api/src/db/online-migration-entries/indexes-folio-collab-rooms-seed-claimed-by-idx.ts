import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261227210531_account_deletion_remainders";

export default {
  id: "indexes-folio-collab-rooms-seed-claimed-by-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "folio_collab_rooms_seed_claimed_by_idx" ON public."folio_collab_rooms" USING btree ("seed_claimed_by") WHERE "seed_claimed_by" IS NOT NULL',
      definitionBody:
        "ON public.folio_collab_rooms USING btree (seed_claimed_by) WHERE (seed_claimed_by IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "folio_collab_rooms_seed_claimed_by_idx",
      tableName: "folio_collab_rooms",
    },
  ],
} satisfies OnlineMigrationEntry;
