/**
 * A source's publisher hold in suites on a real Postgres. Its clock decides
 * whether a hold is open and cannot be moved, so a test states a deadline
 * against that clock, and ends a hold by storing one that has passed.
 */
import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { PUBLISHER_REFUSAL_UNTIL } from "@stll/case-law-ingestion-core/publisher-refusal-hold";

import { caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { databaseNowMs } from "@/api/lib/legal-search/publisher-refusal-hold-read";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

const PASSED_MS = 1;

type PublisherHoldFixture = {
  db: GatedTestDb;
  sourceId: SafeId<"caseLawSource">;
};

const readHoldRow = async ({ db, sourceId }: PublisherHoldFixture) =>
  (
    await db
      .select({ config: caseLawSources.config, nowMs: databaseNowMs })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
  ).at(0) ?? panic("Expected the source row");

/** Epoch milliseconds by the database's clock. */
export const readDatabaseNowMs = async (
  fixture: PublisherHoldFixture,
): Promise<number> => (await readHoldRow(fixture)).nowMs;

/** The stored deadline, passed or not. */
export const readStoredPublisherHold = async (
  fixture: PublisherHoldFixture,
): Promise<number | undefined> => {
  const until = (await readHoldRow(fixture)).config?.[PUBLISHER_REFUSAL_UNTIL];
  return typeof until === "number" ? until : undefined;
};

/** Let the source's hold, and a removal walk's pause for it, be over. */
export const elapsePublisherHold = async ({
  db,
  sourceId,
}: PublisherHoldFixture): Promise<void> => {
  const resumeAt = JSON.stringify(new Date(PASSED_MS).toISOString());
  await db
    .update(caseLawSources)
    .set({
      config: sql`jsonb_set(${caseLawSources.config}, array[${PUBLISHER_REFUSAL_UNTIL}::text], ${String(PASSED_MS)}::text::jsonb)`,
      removalCheckpoint: sql`case when ${caseLawSources.removalCheckpoint} ->> 'status' = 'paused' then jsonb_set(${caseLawSources.removalCheckpoint}, '{resumeAt}', ${resumeAt}::text::jsonb) else ${caseLawSources.removalCheckpoint} end`,
    })
    .where(eq(caseLawSources.id, sourceId));
};
