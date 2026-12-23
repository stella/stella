import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { CYCLE_OUTCOME } from "@stll/legal-atlas/ingestion-cycle";

import { databaseRelations } from "@/api/db/database-relations";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawSources } from "@/api/db/schema";
import { czIsirAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { SOURCE_CONTROL_REFUSAL } from "@/api/handlers/case-law/ingestion/source-controls";
import { createSafeId } from "@/api/lib/branded-types";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import {
  REMOVALS_ENABLED_CONFIG,
  WITHHELD_DESCRIPTOR,
} from "@/api/tests/helpers/controlled-source-row";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const RESTRICTED = WITHHELD_DESCRIPTOR;
const REMOVALS_ON = REMOVALS_ENABLED_CONFIG;
const CURSOR = '{"version":1,"after":30000000}';

type Row = {
  descriptor: CorpusSourceDescriptor | null;
  config: Record<string, unknown>;
};

/** One cycle of the cz-isir source with the given row; counts publisher reads. */
const cycle = async (row: Row, withCheck: boolean) => {
  const client = await createTestPglite();
  const db = drizzle({ client, relations: databaseRelations });
  const scopedDb: ScopedDb = createIngestionRoleScopedDb(db);
  const sourceId = createSafeId<"caseLawSource">();
  const originalFetchPage = czIsirAdapter.fetchPage;
  let fetches = 0;
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.CZ_ISIR,
      name: "Source controls",
      syncCursor: CURSOR,
      ...row,
    });
    const lease = await acquireCaseLawSourceIngestionLease({
      scopedDb,
      sourceId,
    });
    if (lease === null) {
      return panic("Expected source ingestion lease");
    }
    czIsirAdapter.fetchPage = async () => {
      fetches += 1;
      return await Promise.resolve(
        Result.ok({
          decisions: [],
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          nextCursor: null,
        }),
      );
    };
    const result = await runIngestionPipeline({
      publisherGate: getPublisherRequestGate(),
      scopedDb,
      source: lease.source,
      sourceLease: lease,
      checkPublisherProceedings: withCheck
        ? async () => await Promise.resolve([])
        : undefined,
      maxPages: 1,
    });
    const [stored] = await db
      .select({ syncCursor: caseLawSources.syncCursor })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId));
    return { result, fetches, cursor: stored?.syncCursor };
  } finally {
    czIsirAdapter.fetchPage = originalFetchPage;
    await client.close();
  }
};

test("a row without a descriptor reads nothing from the publisher", async () => {
  const { result, fetches, cursor } = await cycle(
    { descriptor: null, config: REMOVALS_ON },
    true,
  );
  expect(result.outcome).toBe(CYCLE_OUTCOME.FAILED);
  expect(result.haltReason).toContain(SOURCE_CONTROL_REFUSAL.REDISTRIBUTABLE);
  expect(fetches).toBe(0);
  expect(cursor).toBe(CURSOR);
});

test("a withheld row without removal reconciliation reads nothing", async () => {
  const { result, fetches, cursor } = await cycle(
    { descriptor: RESTRICTED, config: {} },
    true,
  );
  expect(result.outcome).toBe(CYCLE_OUTCOME.FAILED);
  expect(result.haltReason).toContain(
    SOURCE_CONTROL_REFUSAL.REMOVAL_RECONCILIATION_OFF,
  );
  expect(fetches).toBe(0);
  expect(cursor).toBe(CURSOR);
});

test("a cycle without the proceeding check reads nothing", async () => {
  const { result, fetches } = await cycle(
    { descriptor: RESTRICTED, config: REMOVALS_ON },
    false,
  );
  expect(result.haltReason).toContain(
    SOURCE_CONTROL_REFUSAL.PROCEEDING_CHECK_MISSING,
  );
  expect(fetches).toBe(0);
});

test("a withheld, removal-mirrored row with its check is crawled", async () => {
  const { result, fetches } = await cycle(
    { descriptor: RESTRICTED, config: REMOVALS_ON },
    true,
  );
  expect(result.haltReason).toBeNull();
  expect(fetches).toBe(1);
});
