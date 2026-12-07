import { sql } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import {
  caseLawCourtDirectoryRanks,
  caseLawCourtWeights,
  caseLawFtsConfigs,
} from "@/api/db/schema";

type CourtWeightRow = typeof caseLawCourtWeights.$inferInsert;
type CourtDirectoryRankRow = typeof caseLawCourtDirectoryRanks.$inferInsert;
type FtsConfigRow = typeof caseLawFtsConfigs.$inferInsert;

/**
 * The search-configuration writes: the seed script's, on the service's own
 * connection. Reads live in `case-law-config-read.ts`.
 */
export const upsertCourtWeightRows = async (rows: CourtWeightRow[]) =>
  await rootDb
    .insert(caseLawCourtWeights)
    .values(rows)
    .onConflictDoUpdate({
      // The unique key treats a NULL instance as one value (NULLS NOT
      // DISTINCT), so a row for any instance conflicts with itself like any
      // other.
      target: [
        caseLawCourtWeights.country,
        caseLawCourtWeights.courtPattern,
        caseLawCourtWeights.instance,
      ],
      set: {
        tier: sql`excluded.tier`,
        tierLabel: sql`excluded.tier_label`,
        weight: sql`excluded.weight`,
      },
    });

export const upsertCourtDirectoryRankRows = async (
  rows: CourtDirectoryRankRow[],
) =>
  await rootDb
    .insert(caseLawCourtDirectoryRanks)
    .values(rows)
    .onConflictDoUpdate({
      target: [
        caseLawCourtDirectoryRanks.country,
        caseLawCourtDirectoryRanks.courtId,
      ],
      set: { tier: sql`excluded.tier`, weight: sql`excluded.weight` },
    });

export const upsertFtsConfigRows = async (rows: FtsConfigRow[]) =>
  await rootDb
    .insert(caseLawFtsConfigs)
    .values(rows)
    .onConflictDoUpdate({
      target: [caseLawFtsConfigs.language],
      set: {
        regconfig: sql`excluded.regconfig`,
        useUnaccent: sql`excluded.use_unaccent`,
      },
    });
