import { afterEach, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  caseLawCorpusTombstoneWriter,
  CORPUS_TOMBSTONE_REASON,
  writeCaseLawRedactionTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const SHA_64 = "a".repeat(64);

const makeAddresses = (decisionId: SafeId<"caseLawDecision">, count: number) =>
  Array.from(
    { length: count },
    (_, i) =>
      `pack:case-law/packs/chunk-${decisionId.slice(0, 8)}.pack@${i}+1#${SHA_64}`,
  );

if (!databaseUrl || !runPostgresTests) {
  describe.skip("writeCaseLawRedactionTombstonesTx bounded chunking (Postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("writeCaseLawRedactionTombstonesTx bounded chunking (Postgres)", () => {
    const { db } = openGatedTestDatabase(databaseUrl);
    const createdDecisionIds: SafeId<"caseLawDecision">[] = [];
    const createdSourceIds: SafeId<"caseLawSource">[] = [];

    afterEach(async () => {
      if (createdDecisionIds.length > 0) {
        await db
          .delete(caseLawCorpusTombstones)
          .where(
            inArray(caseLawCorpusTombstones.decisionId, createdDecisionIds),
          );
        createdDecisionIds.length = 0;
      }
      if (createdSourceIds.length > 0) {
        await db
          .delete(caseLawSources)
          .where(inArray(caseLawSources.id, createdSourceIds));
        createdSourceIds.length = 0;
      }
    });

    // timeout: writes 0, 1, 1000, 1001, and 17000 tombstones in real Postgres
    test.each([0, 1, 1000, 1001, 17_000])(
      "writes %i tombstones without hitting Postgres 65,535 bind-param limit",
      async (count) => {
        const decisionId = createSafeId<"caseLawDecision">();
        createdDecisionIds.push(decisionId);
        const addresses = makeAddresses(decisionId, count);

        await db.transaction(async (tx) => {
          await writeCaseLawRedactionTombstonesTx(tx, {
            decisionId,
            addresses,
          });
        });

        const [{ total } = { total: 0 }] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(caseLawCorpusTombstones)
          .where(eq(caseLawCorpusTombstones.decisionId, decisionId));
        expect(total).toBe(count);
      },
      30_000,
    );

    test("handles the same address across two chunks and removes its pack ref", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const decisionId = createSafeId<"caseLawDecision">();
      createdSourceIds.push(sourceId);
      createdDecisionIds.push(decisionId);
      await db.insert(caseLawSources).values({
        id: sourceId,
        name: `Chunk Test ${sourceId.slice(0, 8)}`,
        adapterKey: `chunk-test-${sourceId.slice(0, 8)}`,
      });
      await db.insert(caseLawDecisions).values({
        id: decisionId,
        sourceId,
        country: "CZE",
        language: "cs",
        court: "NS",
        caseNumber: "21 Cdo 1/2026",
      });
      const base = makeAddresses(decisionId, 1001);
      const duplicate = base.at(0);
      expect(duplicate).toBeDefined();
      if (duplicate === undefined) {
        return;
      }
      const packKey = `case-law/packs/chunk-${decisionId.slice(0, 8)}.pack`;
      await db.insert(caseLawCorpusPackRefs).values({
        decisionId,
        kind: "text",
        packKey,
        location: duplicate,
      });

      const entries = [...base, duplicate].flatMap((address) => {
        const location = parseCorpusLocation(address);
        return location.type === "packed" ? [{ location, decisionId }] : [];
      });
      const writer = caseLawCorpusTombstoneWriter({
        scopedDb: async (run) =>
          await db.transaction(async (tx) => await run(tx)),
        reason: CORPUS_TOMBSTONE_REASON.REDACTION,
      });
      await writer(entries);

      const [{ total } = { total: 0 }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(caseLawCorpusTombstones)
        .where(eq(caseLawCorpusTombstones.decisionId, decisionId));
      expect(total).toBe(1001);

      const refs = await db
        .select({ location: caseLawCorpusPackRefs.location })
        .from(caseLawCorpusPackRefs)
        .where(eq(caseLawCorpusPackRefs.decisionId, decisionId));
      expect(refs).toEqual([]);
    });
  });
}
