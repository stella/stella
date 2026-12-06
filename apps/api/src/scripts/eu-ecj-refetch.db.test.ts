import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { ORDERED_DOCUMENT_HOLD_KEY } from "@stll/case-law-ingestion-core/ordered-document-hold";

import { caseLawSources } from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import {
  sendPublisherPart,
  withPublisherPartSource,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { createSafeId } from "@/api/lib/branded-types";
import { createCelexRefetchTracker } from "@/api/scripts/eu-ecj-refetch";
import { applicationRoleDatabase } from "@/api/tests/helpers/application-role-db";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

test("refetch lists held parts as deferred and stays below the failure threshold", async () => {
  const db = drizzle({ client });
  const ingestionDb = createIngestionDb(
    applicationRoleDatabase(markRlsDatabase(db)),
  );
  const sourceId = createSafeId<"caseLawSource">();
  // More held CELEX than the consecutive-failure budget permits.
  const first = 128;
  const plan = Array.from({ length: 11 }, (_, i) => `62022CJ0${first + i}`);
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: ADAPTER_KEYS.EU_ECJ,
    name: "Refetch hold fixture",
    config: {
      [ORDERED_DOCUMENT_HOLD_KEY]: {
        origin: "reconciliation",
        documentId: `62022CJ0${first}:en`,
        canaryPart: "notice",
        marker: {
          type: "document-held",
          scope: "document",
          stopKind: "source_unreachable",
          consecutiveCycles: 1,
          reason: "Notice unread",
        },
      },
    },
  });

  let publisherSends = 0;
  const send = async () => {
    publisherSends += 1;
    return Result.ok(undefined);
  };
  const tracker = createCelexRefetchTracker();
  const outcomes = await withPublisherPartSource(
    ingestionDb,
    sourceId,
    async () => {
      const recorded: string[] = [];
      for (const celex of plan) {
        recorded.push(
          await tracker.visit(celex, async () => {
            const read = await sendPublisherPart(
              "notice",
              ADAPTER_KEYS.EU_ECJ,
              `${celex}:en`,
              send,
            );
            if (read.isErr()) {
              return await Promise.reject(read.error);
            }
            return "completed";
          }),
        );
      }
      return recorded;
    },
  );
  expect(outcomes).toEqual(plan.map(() => "deferred"));
  expect(tracker.consecutiveFailures()).toBe(0);
  expect(tracker.failed).toEqual([]);
  expect(tracker.finish(null)).toEqual({
    type: "completed-with-deferrals",
    deferredCelex: plan,
  });
  expect(publisherSends).toBe(0);
});
