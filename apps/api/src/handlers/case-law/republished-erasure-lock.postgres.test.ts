import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { compareCodeUnit } from "@stll/collation";
import { rejectionOf, settledWithin, WaitTimeoutError } from "@stll/test-kit";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawIndexJobs,
  caseLawSources,
} from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { createSafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { applyRepublishedDecisionBatch } from "@/api/scripts/link-republished-decisions-plan";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !enabled) {
  describe.skip("republished decision erasure locking (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("republished decision erasure locking (postgres)", () => {
    test("linking and erasure coordinate when the retired id sorts first", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const owner = openClient();
        const linker = openClient();
        const eraser = openClient();
        const canonicalSource = createSafeId<"caseLawSource">();
        const republisherSource = createSafeId<"caseLawSource">();
        // Fresh ids: the erasure's audit rows outlive the test, and a fixed id
        // would land in another suite's scan of the audits after its own.
        const [retiredId, canonicalId] = [
          createSafeId<"caseLawDecision">(),
          createSafeId<"caseLawDecision">(),
        ].toSorted(compareCodeUnit);
        if (retiredId === undefined || canonicalId === undefined) {
          panic("expected decision ids");
        }
        const decisionIds = [retiredId, canonicalId];
        expect(retiredId < canonicalId).toBe(true);
        const candidate = {
          canonical: {
            adapterKey: ADAPTER_KEYS.PL_TK,
            createdAt: new Date("2026-10-01"),
            id: canonicalId,
          },
          duplicate: {
            adapterKey: ADAPTER_KEYS.PL_COURTS,
            createdAt: new Date("2026-10-02"),
            id: retiredId,
          },
          disposition: "link" as const,
        };
        const common = {
          country: "POL",
          court: "Concurrency fixture court",
          language: "pl",
          caseNumber: `lock-${canonicalId}`,
          docketFamilyKey: `lock:${canonicalId}`,
          decisionDate: "2026-10-01",
          decisionType: "wyrok",
        };
        await owner.db.insert(caseLawSources).values([
          {
            id: canonicalSource,
            adapterKey: ADAPTER_KEYS.PL_TK,
            name: "Concurrency fixture court",
          },
          {
            id: republisherSource,
            adapterKey: ADAPTER_KEYS.PL_COURTS,
            name: "Concurrency fixture republisher",
          },
        ]);
        await owner.db.insert(caseLawDecisions).values([
          {
            ...common,
            id: canonicalId,
            sourceId: canonicalSource,
            sourceDocumentId: "canonical",
            fulltext: "canonical payload",
          },
          {
            ...common,
            id: retiredId,
            sourceId: republisherSource,
            sourceDocumentId: "retired",
            fulltext: "retired payload",
          },
        ]);
        await owner.db.insert(caseLawDecisionSourceIdentities).values([
          {
            sourceId: canonicalSource,
            sourceDocumentId: "canonical",
            decisionId: canonicalId,
          },
          {
            sourceId: republisherSource,
            sourceDocumentId: "retired",
            decisionId: retiredId,
          },
        ]);

        const sweepRaw = async () => ({
          type: "swept" as const,
          legacy: "none" as const,
        });
        const directScopedDb = transactionScopedDb(eraser.db);
        let releaseLink: (() => void) | undefined;
        let markLinkReady: (() => void) | undefined;
        const linkReady = new Promise<void>((resolve) => {
          markLinkReady = resolve;
        });
        const linking = runExclusiveCitationGraphTransaction(
          linker.db.transaction.bind(linker.db),
          async (tx) => {
            await applyRepublishedDecisionBatch(
              tx,
              { type: "republished" },
              [candidate],
              async () => undefined,
            );
            markLinkReady?.();
            await new Promise<void>((resolve) => {
              releaseLink = resolve;
            });
          },
        );
        await linkReady;
        const erasingAfterLink = redactCaseLawDecision({
          reason: "takedown",
          decisionId: canonicalId,
          scopedDb: directScopedDb,
          sweepRaw,
        });
        expect(
          await rejectionOf(
            settledWithin(erasingAfterLink, {
              description: "erasure to bypass held linking lock",
              timeoutMs: 50, // timeout: bounded window asserting erasure stays blocked on linking lock
            }),
          ),
        ).toBeInstanceOf(WaitTimeoutError);
        expect(await owner.db.select().from(caseLawDecisionAliases)).toEqual(
          [],
        );
        releaseLink?.();
        await linking;
        const linkedErasure = await erasingAfterLink;
        if (Result.isError(linkedErasure)) {
          throw linkedErasure.error;
        }
        expect(linkedErasure.value.type).toBe("redacted");
        expect(
          await owner.db
            .select({
              id: caseLawDecisions.id,
              redactedAt: caseLawDecisions.redactedAt,
              fulltext: caseLawDecisions.fulltext,
            })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, decisionIds)),
        ).toEqual(
          expect.arrayContaining(
            decisionIds.map((id) => ({
              id,
              redactedAt: expect.any(Date),
              fulltext: null,
            })),
          ),
        );

        const [retiredId2, canonicalId2] = [
          createSafeId<"caseLawDecision">(),
          createSafeId<"caseLawDecision">(),
        ].toSorted(compareCodeUnit);
        if (retiredId2 === undefined || canonicalId2 === undefined) {
          panic("expected second phase decision ids");
        }
        const phase2DecisionIds = [retiredId2, canonicalId2];
        expect(retiredId2 < canonicalId2).toBe(true);
        const phase2Candidate = {
          canonical: {
            adapterKey: ADAPTER_KEYS.PL_TK,
            createdAt: new Date("2026-10-01"),
            id: canonicalId2,
          },
          duplicate: {
            adapterKey: ADAPTER_KEYS.PL_COURTS,
            createdAt: new Date("2026-10-02"),
            id: retiredId2,
          },
          disposition: "link" as const,
        };
        const phase2Common = {
          country: "POL",
          court: "Concurrency fixture court",
          language: "pl",
          caseNumber: `lock-${canonicalId2}`,
          docketFamilyKey: `lock:${canonicalId2}`,
          decisionDate: "2026-10-01",
          decisionType: "wyrok",
        };
        await owner.db.insert(caseLawDecisions).values([
          {
            ...phase2Common,
            id: canonicalId2,
            sourceId: canonicalSource,
            sourceDocumentId: "canonical-2",
            fulltext: "canonical payload",
          },
          {
            ...phase2Common,
            id: retiredId2,
            sourceId: republisherSource,
            sourceDocumentId: "retired-2",
            fulltext: "retired payload",
          },
        ]);
        await owner.db.insert(caseLawDecisionSourceIdentities).values([
          {
            sourceId: canonicalSource,
            sourceDocumentId: "canonical-2",
            decisionId: canonicalId2,
          },
          {
            sourceId: republisherSource,
            sourceDocumentId: "retired-2",
            decisionId: retiredId2,
          },
        ]);
        let releaseErasure: (() => void) | undefined;
        let markErasureReady: (() => void) | undefined;
        let holdFirstTransaction = true;
        const erasureReady = new Promise<void>((resolve) => {
          markErasureReady = resolve;
        });
        const heldScopedDb: ScopedDb = async (operation) =>
          await eraser.db.transaction(async (tx) => {
            const result = await operation(testTransaction(tx));
            if (holdFirstTransaction) {
              holdFirstTransaction = false;
              markErasureReady?.();
              await new Promise<void>((resolve) => {
                releaseErasure = resolve;
              });
            }
            return result;
          });
        const heldErasure = redactCaseLawDecision({
          reason: "takedown",
          decisionId: canonicalId2,
          scopedDb: heldScopedDb,
          sweepRaw,
        });
        await erasureReady;
        const linkingAfterErasure = runExclusiveCitationGraphTransaction(
          linker.db.transaction.bind(linker.db),
          async (tx) =>
            await applyRepublishedDecisionBatch(
              tx,
              { type: "republished" },
              [phase2Candidate],
              async () => panic("An erased pair must not be reconciled"),
            ),
        );
        expect(
          await rejectionOf(
            settledWithin(linkingAfterErasure, {
              description: "linking to bypass held erasure lock",
              timeoutMs: 50, // timeout: bounded window asserting linking stays blocked on erasure lock
            }),
          ),
        ).toBeInstanceOf(WaitTimeoutError);
        releaseErasure?.();
        const [erasureOutcome, linkOutcome] = await Promise.all([
          heldErasure,
          linkingAfterErasure,
        ]);
        if (Result.isError(erasureOutcome)) {
          throw erasureOutcome.error;
        }
        expect(linkOutcome).toEqual([
          { type: "skipped_erased", retiredId: retiredId2 },
        ]);

        // The suites share one database, and these fixed ids sort first and
        // last: an erasure audit left behind would sit past the cursor of any
        // later suite that pages over the audits.
        const allDecisionIds = [...decisionIds, ...phase2DecisionIds];
        await owner.db
          .delete(caseLawDecisionAliases)
          .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));
        await owner.db
          .delete(caseLawIndexJobs)
          .where(inArray(caseLawIndexJobs.decisionId, allDecisionIds));
        await owner.db
          .delete(caseLawDecisionSourceIdentities)
          .where(
            inArray(caseLawDecisionSourceIdentities.decisionId, allDecisionIds),
          );
        await owner.db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, allDecisionIds));
        await owner.db
          .delete(caseLawSources)
          .where(
            inArray(caseLawSources.id, [canonicalSource, republisherSource]),
          );
      });
    }, 30_000);
  });
}
