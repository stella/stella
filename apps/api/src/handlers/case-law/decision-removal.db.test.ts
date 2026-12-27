import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, getTableName, type SQL, sql, type Table } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { rejectionOf } from "@stll/property-testing/rejection";

import { organization, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitationArrivals,
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisionFallbackIdentities,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawHeldDecisionAttachments,
  caseLawIndexJobs,
  caseLawMatterLinks,
  caseLawRawSweeps,
  caseLawRemovalReconciliationItems,
  caseLawRemovedDecisions,
  caseLawSources,
  caseLawWithdrawalHolds,
  caseLawWithdrawalStatus,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  workspaces,
} from "@/api/db/schema";
import type { CaseLawErasureReason } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { removeErasedCaseLawDecisionTx } from "@/api/handlers/case-law/decision-removal";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { decisionMatterLinkExistsSql } from "@/api/handlers/case-law/matter-links/decision-reference";
import { deleteMatterLinkHandler } from "@/api/handlers/case-law/matter-links/delete";
import { toSafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { preserveRemovalFingerprintTx } from "@/api/lib/case-law/decision-storage-identity";
import { readCaseLawVisibilityRevisionTx } from "@/api/lib/case-law/visibility-revision";
import { readWithdrawnCopies } from "@/api/lib/case-law/withdrawn-copies";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import type { quoteFieldsForProjection } from "@/api/lib/case-law/withdrawn-copy-registry";
import { WITHDRAWN_COPY_REGISTRY } from "@/api/lib/case-law/withdrawn-copy-registry";
import { proveTextOnlyPersistedChatMessageContent } from "@/api/lib/chat/persisted-message-content";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { ensureCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import { REMOVAL_RETRY_KIND } from "@/api/lib/legal-search/removal-reconciliation-state";
import {
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestCaseLawReader } from "@/api/tests/helpers/withdrawn-copy-reader";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  CASE_LAW_REMOVAL_STORES,
  clearMarkedDecisionTx,
} from "./removal-stores";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "./withdraw-document";

/**
 * Removing an erased decision row: the removal waits for the projection
 * erasure to settle in every generation, never removes a decision another
 * row or alias still needs, and takes the publisher identities with the row
 * so a later import of the same record starts from nothing.
 */

const SERVING_GENERATION = "case_law_v6";
const BUILDING_GENERATION = "case_law_v7";
const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-0000000003a1",
);
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000003a2",
);
const OTHER_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000003a3",
);
const ORGANIZATION_ID = toSafeId<"organization">("org-removal-matter-links");
const LAWYER_ID = toSafeId<"user">("user-removal-matter-links");
const MATTER_ID = toSafeId<"workspace">("0198e331-e578-7000-8000-0000000003b1");
const LINK_ID = toSafeId<"caseLawMatterLink">(
  "0198e331-e578-7000-8000-0000000003b2",
);
const LINK_NOTE = "Rozhodující pro posouzení lhůty k podání kasační stížnosti.";
const REMOVED_FALLBACK_KEY = 'case-number:v2:["decision","4 As 3/2008"]';
const KEPT_FALLBACK_KEY = 'case-number:v2:["decision","5 As 4/2009"]';

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let fakeS3: FakeS3;

beforeAll(async () => {
  fakeS3 = startFakeS3();
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
  await db.insert(organization).values({
    id: ORGANIZATION_ID,
    name: "Advokátní kancelář Vlček & Doležal",
    slug: "vlcek-dolezal",
    createdAt: new Date("2026-03-02T08:00:00.000Z"),
  });
  await db.insert(user).values({
    id: LAWYER_ID,
    name: "Kristýna Horáková",
    email: "k.horakova@vlcek-dolezal.example.test",
    emailVerified: true,
    createdAt: new Date("2026-03-02T08:00:00.000Z"),
    updatedAt: new Date("2026-03-02T08:00:00.000Z"),
  });
  await db.insert(workspaces).values({
    id: MATTER_ID,
    name: "Kasační stížnost – Malina",
    reference: "2026/0147",
    organizationId: ORGANIZATION_ID,
  });
});

afterAll(async () => {
  fakeS3.stop();
  await client.close();
});

beforeEach(async () => {
  fakeS3.objects.clear();
  await db.delete(caseLawMatterLinks).where(sql`true`);
  await db.delete(caseLawRemovedDecisions).where(sql`true`);
  await db.delete(caseLawCitationArrivals).where(sql`true`);
  await db.delete(caseLawCitations).where(sql`true`);
  await db.delete(caseLawRemovalReconciliationItems).where(sql`true`);
  await db.delete(caseLawWithdrawalHolds).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawDecisionSupplements).where(sql`true`);
  await db.delete(caseLawHeldDecisionAttachments).where(sql`true`);
  await db.delete(caseLawDecisionAliases).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisionFallbackIdentities).where(sql`true`);
  await db.delete(caseLawCorpusTombstones).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(caseLawIndexJobs).where(sql`true`);
  await db.delete(caseLawRawSweeps).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);

  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "removal",
    name: "Removal",
  });
  await db.insert(caseLawDecisions).values([
    {
      id: DECISION_ID,
      sourceId: SOURCE_ID,
      sourceDocumentId: "doc-removed",
      caseNumber: "4 As 3/2008",
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
      fulltext: "Text.",
      contentHash: "a".repeat(64),
    },
    {
      id: OTHER_DECISION_ID,
      sourceId: SOURCE_ID,
      sourceDocumentId: "doc-kept",
      caseNumber: "5 As 4/2009",
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
      fulltext: "Jiný text.",
      contentHash: "b".repeat(64),
    },
  ]);
  await db.insert(caseLawDecisionSourceIdentities).values([
    {
      sourceId: SOURCE_ID,
      sourceDocumentId: "doc-removed",
      decisionId: DECISION_ID,
    },
    {
      sourceId: SOURCE_ID,
      sourceDocumentId: "doc-removed-alias",
      decisionId: DECISION_ID,
    },
    {
      sourceId: SOURCE_ID,
      sourceDocumentId: "doc-kept",
      decisionId: OTHER_DECISION_ID,
    },
  ]);
  await db.insert(caseLawDecisionFallbackIdentities).values([
    {
      sourceId: SOURCE_ID,
      identityKey: REMOVED_FALLBACK_KEY,
      decisionId: DECISION_ID,
    },
    {
      sourceId: SOURCE_ID,
      identityKey: KEPT_FALLBACK_KEY,
      decisionId: OTHER_DECISION_ID,
    },
  ]);
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: SERVING_GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[SERVING_GENERATION],
    ),
    status: "serving",
  });
  await db.transaction(async (tx) => {
    for (const entityId of [DECISION_ID, OTHER_DECISION_ID]) {
      await ensureCorpusProjectionDesiredStateTx(
        testTransaction(tx),
        { family: "case_law", entityId },
        SERVING_GENERATION,
      );
    }
  });
});

/** The import-rollback run the removals in this file act for. */
const ROLLBACK_RUN_ID = toSafeId<"systemScriptRun">(
  "0198e331-e578-7000-8000-0000000003c1",
);
const ROLLBACK = { type: "import-rollback", runId: ROLLBACK_RUN_ID } as const;

const remove = async () =>
  await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) =>
      await removeErasedCaseLawDecisionTx(tx, DECISION_ID, ROLLBACK),
  );

/**
 * A graph transaction whose handle `wrap` stands in for, to watch or race
 * the statements the removal runs.
 */
const removeThrough = async (wrap: (raw: Transaction) => Transaction) =>
  await runExclusiveCitationGraphTransaction(
    async <T>(run: (tx: Transaction) => Promise<T>) =>
      await db.transaction(async (tx) => await run(wrap(testTransaction(tx)))),
    async (tx) =>
      await removeErasedCaseLawDecisionTx(tx, DECISION_ID, ROLLBACK),
  );

/** The erasure of an import rolled back, the only one a removal accepts. */
const erase = async (reason: CaseLawErasureReason = "import_rollback") => {
  const outcome = await redactCaseLawDecision({
    reason,
    decisionId: DECISION_ID,
    scopedDb,
  });
  expect(Result.isOk(outcome)).toBe(true);
};

/** The decision's rows on the index-job trail, oldest first. */
const indexJobs = async () =>
  await db
    .select({
      id: caseLawIndexJobs.id,
      operation: caseLawIndexJobs.operation,
      status: caseLawIndexJobs.status,
      erasureReason: caseLawIndexJobs.erasureReason,
      runId: caseLawIndexJobs.runId,
      erasureJobId: caseLawIndexJobs.erasureJobId,
    })
    .from(caseLawIndexJobs)
    .where(eq(caseLawIndexJobs.decisionId, DECISION_ID))
    .orderBy(caseLawIndexJobs.createdAt, caseLawIndexJobs.id);

/**
 * What the projection worker records once it applied the erase, in one
 * generation or all of them.
 */
const settleProjectionErasure = async (generation?: string) => {
  await db
    .update(corpusIndexProjectionStates)
    .set({
      appliedAction: "erase",
      appliedEpoch: sql`${corpusIndexProjectionStates.desiredEpoch}`,
      appliedRevision: null,
      appliedFingerprint: null,
      appliedIndexId: null,
      appliedAt: sql`now()`,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.entityId, DECISION_ID),
        generation === undefined
          ? undefined
          : eq(corpusIndexProjectionStates.generation, generation),
      ),
    );
  await db
    .delete(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.entityId, DECISION_ID),
        generation === undefined
          ? undefined
          : eq(corpusIndexProjectionIntents.generation, generation),
      ),
    );
};

const rowExists = async (id: typeof DECISION_ID) =>
  (
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
  ).length === 1;

test("legacy metadata fingerprints include the last judge and converge", async () => {
  await client.exec(`
    UPDATE case_law_decisions SET source_document_id = NULL, content_hash = NULL,
      fulltext = NULL, case_number = '4 As 3/2008';
    INSERT INTO case_law_decision_judges (decision_id, role, position, name_key, name_as_printed)
    SELECT id, 'rapporteur', n, n::text,
      CASE WHEN n = 1001 AND id = '${DECISION_ID}' THEN 'Senát B' ELSE 'Senát A' END
    FROM case_law_decisions CROSS JOIN generate_series(1, 1001) AS series(n)
    ORDER BY series.n DESC;
  `);
  for (const expected of [1, 0]) {
    await db.transaction(async (tx) => {
      const rows = await tx.select().from(caseLawDecisions).for("update");
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(
          await preserveRemovalFingerprintTx(testTransaction(tx), row),
        ).toBe(expected);
      }
    });
  }
  const rows = await db.select().from(caseLawDecisions);
  expect(new Set(rows.map((row) => row.fallbackContentHash)).size).toBe(2);
  for (const row of rows) {
    expect(row.fallbackContentHash).toHaveLength(64);
    expect(row.fallbackDocumentHash).toBeNull();
  }
});

test("a decision that was never erased is refused", async () => {
  expect(await remove()).toEqual({ type: "refused", reason: "not-erased" });
  expect(await rowExists(DECISION_ID)).toBe(true);
});

test("removal waits until the projection erasure has settled", async () => {
  await erase();
  expect(await remove()).toEqual({
    type: "refused",
    reason: "removal-pending",
  });
  expect(await rowExists(DECISION_ID)).toBe(true);

  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "removed" });
  expect(await rowExists(DECISION_ID)).toBe(false);
});

test("removal takes the decision's identities and leaves every other row", async () => {
  await erase();
  await settleProjectionErasure();
  const revision = BigInt(await scopedDb(readCaseLawVisibilityRevisionTx));
  expect(await remove()).toEqual({ type: "removed" });
  expect(await scopedDb(readCaseLawVisibilityRevisionTx)).toBe(
    (revision + 1n).toString(),
  );

  expect(
    await db
      .select({
        sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
      })
      .from(caseLawDecisionSourceIdentities),
  ).toEqual([{ sourceDocumentId: "doc-kept" }]);
  expect(
    await db
      .select({ identityKey: caseLawDecisionFallbackIdentities.identityKey })
      .from(caseLawDecisionFallbackIdentities),
  ).toEqual([{ identityKey: KEPT_FALLBACK_KEY }]);
  expect(await rowExists(OTHER_DECISION_ID)).toBe(true);
  // The settled erasure stays as the projection's record of the removal.
  expect(
    await db
      .select({ appliedAction: corpusIndexProjectionStates.appliedAction })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID)),
  ).toEqual([{ appliedAction: "erase" }]);
});

test("a decision an alias names is retired, never removed", async () => {
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: OTHER_DECISION_ID,
    canonicalDecisionId: DECISION_ID,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await erase();
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "refused", reason: "aliased" });
  expect(await rowExists(DECISION_ID)).toBe(true);
});

test("a decision an alias retires is retired, never removed", async () => {
  await erase();
  await settleProjectionErasure();
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: DECISION_ID,
    canonicalDecisionId: OTHER_DECISION_ID,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  expect(await remove()).toEqual({ type: "refused", reason: "aliased" });
  expect(await rowExists(DECISION_ID)).toBe(true);
});

const NOW = new Date("2026-12-09T00:00:00Z");

/** Work an erasure leaves behind when it did not finish. */
const UNSETTLED_ERASURES = {
  "a stored payload pointer": async () => {
    // An erased row takes no address, so the fixture sets the guard aside to
    // leave this pointer as the only unsettled work.
    await db.execute(
      sql`ALTER TABLE case_law_decisions DISABLE TRIGGER case_law_decisions_erased_row_guard`,
    );
    try {
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: "case-law/raw/removal/doc-removed" })
        .where(eq(caseLawDecisions.id, DECISION_ID));
    } finally {
      await db.execute(
        sql`ALTER TABLE case_law_decisions ENABLE TRIGGER case_law_decisions_erased_row_guard`,
      );
    }
  },
  "an identity's stored payload pointer": async () => {
    await db
      .update(caseLawDecisionSourceIdentities)
      .set({ sourceRawS3Key: "case-law/raw/removal/doc-removed-alias" })
      .where(
        eq(
          caseLawDecisionSourceIdentities.sourceDocumentId,
          "doc-removed-alias",
        ),
      );
  },
  "a recovery item": async () => {
    await db.insert(caseLawRemovalReconciliationItems).values({
      sourceId: SOURCE_ID,
      decisionId: DECISION_ID,
      kind: REMOVAL_RETRY_KIND.ERASURE,
      payload: { type: "pending" },
      nextAttemptAt: NOW,
      lastError: "corpus objects remain",
      lastAttemptAt: NOW,
    });
  },
  "a withdrawal hold the decision owns": async () => {
    await db.insert(caseLawWithdrawalHolds).values({
      decisionId: OTHER_DECISION_ID,
      sourceId: SOURCE_ID,
      since: NOW,
      ownerKind: WITHDRAWAL_HOLD_OWNER.ERASURE,
      ownerDecisionId: DECISION_ID,
      state: WITHDRAWAL_HOLD_STATE.PENDING,
      nextAttemptAt: NOW,
    });
  },
  "a corpus pack pointer": async () => {
    await db.insert(caseLawCorpusPackRefs).values({
      decisionId: DECISION_ID,
      kind: "text",
      packKey: "case-law/packs/removal",
      location: "case-law/packs/removal#0",
    });
  },
  "an active corpus upload": async () => {
    await db.insert(caseLawCorpusUploadIntents).values({
      decisionId: DECISION_ID,
      textS3Key: "case-law/text/removal",
      normalizedS3Key: "case-law/sections/removal",
      astS3Key: "case-law/ast/removal",
      leaseExpiresAt: NOW,
    });
  },
} satisfies Record<string, () => Promise<void>>;

test.each(Object.entries(UNSETTLED_ERASURES))(
  "a removal waits for the erasure to finish: %s",
  async (_name, leaveBehind) => {
    await erase();
    await settleProjectionErasure();
    await leaveBehind();
    expect(await remove()).toEqual({
      type: "refused",
      reason: "erasure-unsettled",
    });
    expect(await rowExists(DECISION_ID)).toBe(true);
  },
);

test("a hold on the decision goes with the row and a cleanup upload stays for its worker", async () => {
  await erase();
  await settleProjectionErasure();
  await db.insert(caseLawWithdrawalHolds).values({
    decisionId: DECISION_ID,
    sourceId: SOURCE_ID,
    since: NOW,
    ownerKind: WITHDRAWAL_HOLD_OWNER.ERASURE,
    ownerDecisionId: OTHER_DECISION_ID,
    state: WITHDRAWAL_HOLD_STATE.PENDING,
    nextAttemptAt: NOW,
  });
  await db.insert(caseLawCorpusUploadIntents).values({
    decisionId: DECISION_ID,
    textS3Key: "case-law/text/removal",
    normalizedS3Key: "case-law/sections/removal",
    astS3Key: "case-law/ast/removal",
    leaseExpiresAt: NOW,
    status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    nextCleanupAt: NOW,
  });
  expect(await remove()).toEqual({ type: "removed" });
  expect(await rowExists(DECISION_ID)).toBe(false);
  expect(
    await db
      .select({ decisionId: caseLawWithdrawalHolds.decisionId })
      .from(caseLawWithdrawalHolds),
  ).toEqual([]);
  // The intent names objects, not the row: its worker still deletes them.
  expect(
    await db
      .select({
        decisionId: caseLawCorpusUploadIntents.decisionId,
        status: caseLawCorpusUploadIntents.status,
      })
      .from(caseLawCorpusUploadIntents),
  ).toEqual([
    {
      decisionId: DECISION_ID,
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    },
  ]);
});

test.each(["a supplement", "a hosted attachment"])(
  "a decision holding %s from another record is refused",
  async (content) => {
    await erase();
    await settleProjectionErasure();
    await (content === "a supplement"
      ? db.insert(caseLawDecisionSupplements).values({
          sourceId: SOURCE_ID,
          sourceDocumentId: "doc-reasons",
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          caseNumber: "4 As 3/2008",
          court: "Nejvyšší správní soud",
          language: "cs",
          judgmentDecisionTypes: ["rozsudek"],
          documentAst: EMPTY_AST,
          sourceHash: "c".repeat(64),
          metadata: {},
          observedAt: NOW,
          decisionId: DECISION_ID,
          mergedSourceHash: "c".repeat(64),
        })
      : db.insert(caseLawHeldDecisionAttachments).values({
          sourceId: SOURCE_ID,
          sourceDocumentId: "doc-attachment",
          hostDecisionId: DECISION_ID,
          matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
          sourceUrl: "https://example.test/attachment",
          sourceHash: "d".repeat(64),
          sourceRawS3Key: "case-law/raw/removal/attachment",
          sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          observedAt: NOW,
          observationOrder: 1n,
        }));
    expect(await remove()).toEqual({
      type: "refused",
      reason: "holds-publisher-content",
    });
    expect(await rowExists(DECISION_ID)).toBe(true);
  },
);

test("removal waits for every registered generation and every intent", async () => {
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: BUILDING_GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[BUILDING_GENERATION],
    ),
    status: "building",
  });
  await db.transaction(async (tx) => {
    await ensureCorpusProjectionDesiredStateTx(
      testTransaction(tx),
      { family: "case_law", entityId: DECISION_ID },
      BUILDING_GENERATION,
    );
  });
  await erase();
  // The serving generation settled, the building one has not.
  await settleProjectionErasure(SERVING_GENERATION);
  expect(await remove()).toEqual({
    type: "refused",
    reason: "removal-pending",
  });
  // Every state settled, but an earlier revision is still outstanding.
  await settleProjectionErasure(BUILDING_GENERATION);
  await db.insert(corpusIndexProjectionIntents).values({
    family: "case_law",
    generation: BUILDING_GENERATION,
    entityId: DECISION_ID,
    epoch: 1n,
    fingerprint: "a".repeat(64),
    indexId: `${BUILDING_GENERATION}_cs_sk`,
    status: "reserved",
    leaseToken: "0198e331-e578-7000-8000-0000000003a4",
    leaseExpiresAt: NOW,
  });
  expect(await remove()).toEqual({
    type: "refused",
    reason: "removal-pending",
  });
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "removed" });
});

test("an identity bound while the removal takes its locks refuses it", async () => {
  await erase();
  await settleProjectionErasure();
  const outcome = await removeThrough((raw) => {
    // An import binds a new publisher id to the row after the removal read
    // its identities: here, at the first lock statement after that read.
    let read = false;
    let bound = false;
    return new Proxy(raw, {
      get: (target, property, receiver) => {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== "function") {
          return value;
        }
        if (property === "select") {
          return (...args: unknown[]): unknown => {
            read = true;
            const builder: unknown = Reflect.apply(value, target, args);
            return builder;
          };
        }
        if (property === "execute") {
          return async (...args: unknown[]): Promise<unknown> => {
            if (read && !bound) {
              bound = true;
              await target.insert(caseLawDecisionSourceIdentities).values({
                sourceId: SOURCE_ID,
                sourceDocumentId: "doc-late",
                decisionId: DECISION_ID,
              });
            }
            const result: unknown = await Reflect.apply(value, target, args);
            return result;
          };
        }
        const method: unknown = value.bind(target);
        return method;
      },
    });
  });
  expect(outcome).toEqual({ type: "refused", reason: "identities-changed" });
  expect(await rowExists(DECISION_ID)).toBe(true);
});

test("removal admits the graph, then locks republication, identities and the row, before any delete", async () => {
  await erase();
  await settleProjectionErasure();
  const dialect = new PgDialect();
  const statements: { text: string; params: string }[] = [];
  const outcome = await removeThrough(
    (raw) =>
      new Proxy(raw, {
        get: (target, property, receiver) => {
          const value: unknown = Reflect.get(target, property, receiver);
          if (typeof value !== "function") {
            return value;
          }
          if (property === "execute") {
            return async (query: SQL): Promise<unknown> => {
              const rendered = dialect.sqlToQuery(query);
              statements.push({
                text: rendered.sql,
                params: JSON.stringify(rendered.params),
              });
              const result: unknown = await Reflect.apply(value, target, [
                query,
              ]);
              return result;
            };
          }
          // A builder delete runs when awaited, which the removal does at
          // once: its call marks its place among the statements.
          if (property === "delete") {
            return (table: Table): unknown => {
              statements.push({
                text: `delete from ${getTableName(table)}`,
                params: "[]",
              });
              const builder: unknown = Reflect.apply(value, target, [table]);
              return builder;
            };
          }
          const method: unknown = value.bind(target);
          return method;
        },
      }),
  );
  expect(outcome).toEqual({ type: "removed" });
  const deletes = statements.filter(({ text }) =>
    /^\s*delete\s+from\b/iu.test(text),
  );
  expect(deletes.map(({ text }) => text)).toEqual(
    expect.arrayContaining([
      "delete from case_law_decision_source_identities",
      "delete from case_law_decision_fallback_identities",
      "delete from case_law_decisions",
    ]),
  );
  const first = (
    matches: (statement: (typeof statements)[number]) => boolean,
  ) => statements.findIndex(matches);
  const republication = first(({ text }) =>
    text.includes("pg_advisory_xact_lock_shared"),
  );
  const identities = ["doc-removed", "doc-removed-alias"].map((key) =>
    first(({ params }) => params.includes(`${SOURCE_ID}:${key}`)),
  );
  const fallback = first(({ params }) =>
    params.includes(
      JSON.stringify(`${SOURCE_ID}:${REMOVED_FALLBACK_KEY}`).slice(1, -1),
    ),
  );
  const row = first(
    ({ text }) =>
      text.includes("FROM case_law_decisions") && text.includes("FOR UPDATE"),
  );
  const graph = first(({ text }) => text.includes("pg_advisory_xact_lock("));
  expect(graph).toBeGreaterThanOrEqual(0);
  expect(republication).toBeGreaterThan(graph);
  for (const identity of identities) {
    expect(identity).toBeGreaterThan(republication);
    expect(identity).toBeLessThan(fallback);
  }
  expect(fallback).toBeLessThan(row);
  const firstDelete = first(({ text }) => /^\s*delete\s+from\b/iu.test(text));
  expect(firstDelete).toBeGreaterThan(row);
});

test("a missing decision is refused", async () => {
  await erase();
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "removed" });
  expect(await remove()).toEqual({ type: "refused", reason: "not-found" });
});

test("a citation of the removed decision stays with its citing decision and is answered again", async () => {
  await db.insert(caseLawCitations).values({
    citingDecisionId: OTHER_DECISION_ID,
    citedDecisionId: DECISION_ID,
    citationText: "4 As 3/2008",
    resolutionStatus: "resolved",
  });
  await erase();
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "removed" });
  const citations = await db
    .select({
      citedDecisionId: caseLawCitations.citedDecisionId,
      resolutionStatus: caseLawCitations.resolutionStatus,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.citingDecisionId, OTHER_DECISION_ID));
  expect(citations).toHaveLength(1);
  expect(citations[0]?.citedDecisionId).toBeNull();
  expect(citations[0]?.resolutionStatus).not.toBe("resolved");
});

const linkToMatter = async () => {
  await db.insert(caseLawMatterLinks).values({
    id: LINK_ID,
    decisionId: DECISION_ID,
    workspaceId: MATTER_ID,
    note: LINK_NOTE,
    linkedBy: LAWYER_ID,
  });
};

const storedLinks = async () =>
  await db
    .select({
      decisionId: caseLawMatterLinks.decisionId,
      note: caseLawMatterLinks.note,
    })
    .from(caseLawMatterLinks);

test("a decision a matter links is refused, and the link and its note stay", async () => {
  await linkToMatter();
  await erase();
  await settleProjectionErasure();

  expect(await remove()).toEqual({ type: "refused", reason: "matter-linked" });
  expect(await rowExists(DECISION_ID)).toBe(true);
  expect(await storedLinks()).toEqual([
    { decisionId: DECISION_ID, note: LINK_NOTE },
  ]);
  // The refusal came before every write: the identities are all still there.
  expect(
    await db
      .select({ key: caseLawDecisionFallbackIdentities.identityKey })
      .from(caseLawDecisionFallbackIdentities)
      .where(eq(caseLawDecisionFallbackIdentities.decisionId, DECISION_ID)),
  ).toEqual([{ key: REMOVED_FALLBACK_KEY }]);
});

test("once its user unlinks the decision from the matter, the removal proceeds", async () => {
  await linkToMatter();
  await erase();
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "refused", reason: "matter-linked" });

  expect(
    await deleteMatterLinkHandler({
      scopedDb,
      workspaceId: MATTER_ID,
      linkId: LINK_ID,
      recordAuditEvent: async () => undefined,
    }),
  ).toEqual({ success: true });
  expect(await remove()).toEqual({ type: "removed" });
  expect(await rowExists(DECISION_ID)).toBe(false);
});

test("the ingestion role, which no policy lets read a link, still learns one exists", async () => {
  await linkToMatter();
  const read = async (decisionId: typeof DECISION_ID) =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      return executedRows(
        await tx.execute(
          sql`SELECT ${decisionMatterLinkExistsSql(sql`${decisionId}::uuid`)} AS linked`,
        ),
      );
    });
  expect(await read(DECISION_ID)).toEqual([{ linked: true }]);
  expect(await read(OTHER_DECISION_ID)).toEqual([{ linked: false }]);
  expect(
    executedRows(
      await db.execute(sql`
        SELECT
          has_table_privilege('stella_ingestion', 'public.case_law_matter_links', 'SELECT') AS ingestion_reads_links,
          has_function_privilege('stella', 'public.case_law_decision_matter_link_exists(uuid)', 'EXECUTE') AS request_executes
      `),
    ),
  ).toEqual([{ ingestion_reads_links: false, request_executes: false }]);
  // The read sees every link only as the owner of a table whose policies do
  // not bind its owner; forcing them would hide links and must fail here.
  expect(
    executedRows(
      await db.execute(sql`
        SELECT procedure.prosecdef AS definer,
          pg_catalog.pg_get_userbyid(procedure.proowner) = pg_catalog.pg_get_userbyid(relation.relowner) AS owns_links,
          relation.relforcerowsecurity AS forced
        FROM pg_catalog.pg_proc procedure, pg_catalog.pg_class relation
        WHERE procedure.oid = 'public.case_law_decision_matter_link_exists(uuid)'::regprocedure
          AND relation.oid = 'public.case_law_matter_links'::regclass
      `),
    ),
  ).toEqual([{ definer: true, owns_links: true, forced: false }]);
});

const UNKNOWN_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-0000000003c1",
);

/** The verdict every reader of a tenant's copy reads, through its one owner. */
const readCopyVerdict = async () => {
  const read = await readWithdrawnCopies({
    values: null,
    decisionIds: [DECISION_ID, UNKNOWN_DECISION_ID],
    caseLawDb: createTestCaseLawReader(() => asTestRaw<TestDatabase>(db)),
  });
  if (Result.isError(read)) {
    throw read.error;
  }
  return read.value;
};

const QUOTE = "Lhůta k podání kasační stížnosti počíná běžet doručením.";

/** Each read projection a registered copy goes through. */
type CopyProjection = Parameters<typeof quoteFieldsForProjection>[0];

/** One copy of each kind a tenant keeps, as its reader shows it. */
const COPY_READS = {
  annotation: (verdict) =>
    verdict.annotation(
      {
        quote: QUOTE,
        quotePrefix: "Soud uvedl: ",
        quoteSuffix: ".",
        body: "Ověřit lhůtu.",
      },
      DECISION_ID,
    ),
  answer: (verdict) =>
    verdict.answer({
      decisionId: DECISION_ID,
      quote: QUOTE,
      continuationSpans: [
        { paragraphId: "p4", startOffset: 0, endOffset: 12, quote: QUOTE },
      ],
    }),
  answerMessage: (verdict) =>
    verdict.answerMessage(
      {
        role: "assistant",
        content: `Podle soudu: ${QUOTE}`,
        citations: [{ decisionId: DECISION_ID, paragraphId: "p4" }],
      },
      DECISION_ID,
    ),
  chat: (verdict) =>
    verdict.chat({
      role: "assistant",
      content: proveTextOnlyPersistedChatMessageContent({
        version: 3,
        data: [
          {
            type: "text",
            content: `${QUOTE} [rozhodnutí](#stella-decision=${DECISION_ID})`,
          },
        ],
      }),
    }),
  compaction: (verdict) =>
    verdict.compaction(
      {
        summaryMarkdown: QUOTE,
        summary: {
          version: 1,
          goal: QUOTE,
          blocked: [],
          constraints: [],
          criticalContext: [],
          done: [],
          inProgress: [],
          keyDecisions: [],
          modifiedFiles: [],
          nextSteps: [],
          readFiles: [],
        },
      },
      DECISION_ID,
    ),
  marker: (verdict) => verdict.marker({ decisionId: DECISION_ID }),
  skillBuild: (verdict) =>
    verdict.skillBuild({
      sources: [
        {
          kind: "case_law",
          title: QUOTE,
          lawAsOf: null,
          note: null,
          reference: { type: "decision", decisionId: DECISION_ID },
        },
      ],
    }),
  thread: (verdict) =>
    verdict.thread({
      title: QUOTE,
      titleSource: "ai",
      subjectDecisionId: DECISION_ID,
      recapText: QUOTE,
      generationProvenance: null,
    }),
} satisfies Record<
  CopyProjection,
  (verdict: WithdrawnCopyProjection) => unknown
>;

test("every kind of copy the registry names has a removal case", () => {
  const kinds = new Set(
    Object.values(WITHDRAWN_COPY_REGISTRY).flatMap(({ fields }) =>
      Object.values<{ projection: string }>(fields).map(
        ({ projection }) => projection,
      ),
    ),
  );
  expect([...kinds].toSorted()).toEqual(Object.keys(COPY_READS).toSorted());
});

for (const [kind, readCopy] of Object.entries(COPY_READS)) {
  test(`a ${kind} copy of a removed decision stays hidden as it was while erased`, async () => {
    const live = readCopy(await readCopyVerdict());
    await erase();
    await settleProjectionErasure();
    const erased = readCopy(await readCopyVerdict());
    // The copy shows the quote while the decision is served, so the fixture
    // reaches the masking.
    expect(erased).not.toEqual(live);

    expect(await remove()).toEqual({ type: "removed" });
    expect(await rowExists(DECISION_ID)).toBe(false);
    const verdict = await readCopyVerdict();
    expect(readCopy(verdict)).toEqual(erased);
    // An id no decision ever had is not withdrawn.
    expect(verdict.marker(null, UNKNOWN_DECISION_ID)).toBeNull();
  });
}

test("the withdrawal status lists a removed decision, and only one row for it", async () => {
  await erase();
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "removed" });
  expect(
    await db
      .select({
        decisionId: caseLawWithdrawalStatus.decisionId,
        status: caseLawWithdrawalStatus.status,
      })
      .from(caseLawWithdrawalStatus)
      .where(eq(caseLawWithdrawalStatus.decisionId, DECISION_ID)),
  ).toEqual([{ decisionId: DECISION_ID, status: "withdrawn" }]);
  expect(
    await db
      .select({ decisionId: caseLawRemovedDecisions.decisionId })
      .from(caseLawRemovedDecisions),
  ).toEqual([{ decisionId: DECISION_ID }]);
  // The public-law reader sees it through its existing grant on the view.
  expect(
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_public_law_reader`);
      return executedRows(
        await tx.execute(
          sql`SELECT decision_id, status FROM case_law_withdrawal_status WHERE decision_id = ${DECISION_ID}::uuid`,
        ),
      );
    }),
  ).toEqual([{ decision_id: DECISION_ID, status: "withdrawn" }]);
  // The view reads the record as its owner, past the record's unforced
  // policies; the removal writes it on the ingestion role.
  expect(
    executedRows(
      await db.execute(sql`
        SELECT view.relowner = record.relowner AS same_owner,
          record.relforcerowsecurity AS forced,
          has_table_privilege('stella_ingestion', 'public.case_law_removed_decisions', 'INSERT') AS ingestion_inserts,
          has_table_privilege('stella_public_law_reader', 'public.case_law_removed_decisions', 'SELECT') AS reader_selects
        FROM pg_catalog.pg_class view, pg_catalog.pg_class record
        WHERE view.oid = 'public.case_law_withdrawal_status'::regclass
          AND record.oid = 'public.case_law_removed_decisions'::regclass
      `),
    ),
  ).toEqual([
    {
      same_owner: true,
      forced: false,
      ingestion_inserts: true,
      reader_selects: false,
    },
  ]);
});

test("a removed id stays withdrawn when a row with it is written again", async () => {
  await erase();
  await settleProjectionErasure();
  expect(await remove()).toEqual({ type: "removed" });
  // A local re-seed writes the same id again, served and not withdrawn.
  await db.insert(caseLawDecisions).values({
    id: DECISION_ID,
    sourceId: SOURCE_ID,
    sourceDocumentId: "doc-reseeded",
    caseNumber: "4 As 3/2008",
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    fulltext: "Text.",
    contentHash: "c".repeat(64),
  });
  const statuses = async () =>
    await db
      .select({ status: caseLawWithdrawalStatus.status })
      .from(caseLawWithdrawalStatus)
      .where(eq(caseLawWithdrawalStatus.decisionId, DECISION_ID));
  expect(await statuses()).toEqual([{ status: "withdrawn" }]);
  // Withdrawn again on its own row, it is still listed once.
  await db
    .update(caseLawDecisions)
    .set({ textWithdrawnAt: NOW })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  expect(await statuses()).toEqual([{ status: "withdrawn" }]);
});

test("a removal keeps the erasure's trail and records itself beside it", async () => {
  await erase();
  await settleProjectionErasure();
  const trail = await indexJobs();
  expect(trail).toHaveLength(1);
  const erasure = trail.at(0) ?? panic("The erasure recorded no trail row");
  expect(erasure).toMatchObject({
    operation: "redact",
    status: "succeeded",
    erasureReason: "import_rollback",
    runId: null,
    erasureJobId: null,
  });
  expect(await remove()).toEqual({ type: "removed" });
  expect(await rowExists(DECISION_ID)).toBe(false);
  expect(await indexJobs()).toEqual([
    erasure,
    {
      id: expect.any(String),
      operation: "remove",
      status: "succeeded",
      erasureReason: null,
      runId: ROLLBACK_RUN_ID,
      erasureJobId: erasure.id,
    },
  ]);
});

test.each(["takedown", "personal_data"] as const)(
  "a settled %s erasure is refused, and nothing is written",
  async (reason) => {
    await erase(reason);
    await settleProjectionErasure();
    const trail = await indexJobs();
    expect(await remove()).toEqual({
      type: "refused",
      reason: "not-import-rollback",
    });
    expect(await rowExists(DECISION_ID)).toBe(true);
    expect(await indexJobs()).toEqual(trail);
    expect(await db.select().from(caseLawRemovedDecisions)).toEqual([]);
  },
);

test("an erasure recorded without a cause is not removable", async () => {
  await erase();
  await settleProjectionErasure();
  await db
    .update(caseLawIndexJobs)
    .set({ erasureReason: null })
    .where(eq(caseLawIndexJobs.decisionId, DECISION_ID));
  expect(await remove()).toEqual({
    type: "refused",
    reason: "not-import-rollback",
  });
});

test("a refused removal records nothing", async () => {
  expect(await remove()).toEqual({ type: "refused", reason: "not-erased" });
  expect(await db.select().from(caseLawRemovedDecisions)).toEqual([]);
});

const copyStores = Object.entries(CASE_LAW_REMOVAL_STORES).flatMap(
  ([name, store]) =>
    store.type === "copies"
      ? [{ name, owner: store.owner, table: store.table }]
      : [],
);
const GENERATION = "0198e331-e578-7000-8000-0000000003f2";
const STAMP = "verdikt";
const DIGEST = "d".repeat(64);
const typedMarkers: Record<string, SQL> = {
  id: sql`gen_random_uuid()`,
  role: sql`'rapporteur'`,
  position: sql`1`,
  reviewed_sheet_number: sql`'91'`,
  outcome: sql`'upheld'`,
  source: sql`'opening'`,
  evidence_classification: sql`'opening_only'`,
  parser_version: sql`2`,
  generation: sql`${GENERATION}`,
  ordinal: sql`0`,
  preview_generation: sql`${GENERATION}`,
  regconfig: sql`'simple'`,
  language: sql`'cs'`,
  polarity: sql`'positive'`,
  doctrinal_treatment: sql`'distinguishes'`,
  origin: sql`'ai-annotation'`,
  produced_at: sql`now()`,
  prompt_sha256: sql`${DIGEST}`,
  evidence_sha256: sql`${DIGEST}`,
  text_revision_sha256: sql`${DIGEST}`,
  kind: sql`'precedent'`,
  identifier_type: sql`'case-number'`,
  cited_decision_type_hint: sql`'rozsudek'`,
  cited_court_country: sql`'CZE'`,
  cited_sheet_number: sql`'91'`,
  cited_part: sql`'majority'`,
  resolution_status: sql`'resolved'`,
  resolution_rule_id: sql`'unique-key'`,
  resolution_attempted_at: sql`now()`,
  polarity_source: sql`'rule'`,
  polarity_evidence_windows: sql`'[{"start":91,"end":99}]'::jsonb`,
  jurisdiction: sql`'CZE'`,
  work_number: sql`89`,
  work_year: sql`2012`,
  unit: sql`'section'`,
  section: sql`91`,
  work_source: sql`'number'`,
  span_role: sql`'printed'`,
  selection: sql`'misprint-correction'`,
  target_status: sql`'work_not_held'`,
  confidence: sql`0.95`,
  applied_version_date_relation: sql`NULL`,
  applied_version_basis: sql`'stated_version'`,
  version_evidence_kind: sql`'stated_version'`,
  applied_version_expression_date: sql`'2025-01-02'`,
  span_start: sql`1`,
  span_end: sql`9`,
  version_evidence_start: sql`1`,
  version_evidence_end: sql`9`,
  name_start: sql`1`,
  name_end: sql`9`,
  print_start: sql`1`,
  print_end: sql`9`,
};

const copyColumns = (store: (typeof copyStores)[number]) =>
  getTableConfig(store.table).columns.filter(
    (column) =>
      /^(text|varchar|character varying|jsonb|tsvector|vector)/u.test(
        column.getSQLType(),
      ) || column.name.endsWith("_s3_key"),
  );

const plantCopies = async (id: typeof DECISION_ID) => {
  const other = id === DECISION_ID ? OTHER_DECISION_ID : DECISION_ID;
  // A membership is produced by a provision. A preview needs its parent first.
  for (const store of copyStores.toReversed()) {
    if (store.name === "case_law_statute_citation_memberships") {
      continue;
    }
    const fields = new Map<string, SQL>([[store.owner.name, sql`${id}`]]);
    const columns = getTableConfig(store.table).columns;
    for (const { name } of columns) {
      const typed = typedMarkers[name];
      if (typed) {
        fields.set(name, typed);
      }
      if (name === "cited_decision_id") {
        fields.set(name, sql`${other}`);
        if (id === OTHER_DECISION_ID) {
          fields.delete(name);
          fields.set("resolution_status", sql`'pending'`);
        }
      }
    }
    if (id === OTHER_DECISION_ID && store.name === "case_law_citations") {
      fields.set("resolution_rule_id", sql`NULL`);
      fields.set("resolution_attempted_at", sql`NULL`);
    }
    for (const column of copyColumns(store)) {
      if (fields.has(column.name)) {
        continue;
      }
      const marker = `${STAMP}${column.name.slice(0, 6)}${column.name.length}`;
      switch (column.getSQLType()) {
        case "jsonb":
          fields.set(
            column.name,
            sql`jsonb_build_object('passage', ${marker}::text)`,
          );
          break;
        case "tsvector":
          fields.set(column.name, sql`to_tsvector('simple', ${marker})`);
          break;
        default:
          fields.set(column.name, sql`${marker}`);
      }
    }
    await db.execute(sql`INSERT INTO ${store.table}
      (${sql.join(
        [...fields.keys()].map((name) => sql.identifier(name)),
        sql`, `,
      )})
      VALUES (${sql.join([...fields.values()], sql`, `)})`);
  }
  await db.execute(sql`INSERT INTO case_law_provision_citations
    (id,decision_id,jurisdiction,work_identifier,work_number,work_year,work_collection,unit,section,
     anchor,sentence_text,span_start,span_end,confidence,applied_version_basis,applied_version_date,
     applied_version_date_relation,version_evidence_start,version_evidence_end,version_evidence_kind)
    VALUES (gen_random_uuid(), ${id}, 'CZE','89/2012',89,2012,'sb','section',91,'s91',
      ${STAMP},20,28,0.95,'stated_date','2025-01-02','until',1,9,'stated_date')`);
  for (const { table } of copyStores.filter(
    ({ name }) => name.endsWith("_reviews") && name.includes("citation"),
  )) {
    const doctrine =
      table ===
      CASE_LAW_REMOVAL_STORES.case_law_citation_doctrine_reviews.table;
    await db.execute(sql`INSERT INTO ${table}
      (id, citing_decision_id, citation_key, origin, review_ref, ${sql.identifier(doctrine ? "doctrinal_treatment" : "polarity")})
      VALUES (gen_random_uuid(), ${id}, 'manual', 'human-review', 'sbirka', ${doctrine ? "not_stated" : "positive"})`);
    if (doctrine) {
      await db.execute(sql`INSERT INTO ${table}
      (id, citing_decision_id, citation_key, origin, review_ref, doctrinal_treatment, evidence_quote)
      VALUES (gen_random_uuid(), ${id}, 'passage', 'human-review', 'sbirka', 'distinguishes', ${STAMP})`);
    }
  }
};

const readCopies = async (id: typeof DECISION_ID) => {
  const copies = new Map<string, Record<string, unknown>[]>();
  for (const { name, owner } of copyStores) {
    const { rows } = await client.query<Record<string, unknown>>(
      `SELECT * FROM "${name}" WHERE "${owner.name}" = $1 ORDER BY 1, 2`,
      [id],
    );
    copies.set(name, rows);
  }
  return copies;
};

test.each(["erasure", "withdrawal", "parse"] as const)(
  "decision copies after %s follow ownership across every stored column",
  async (event) => {
    await plantCopies(DECISION_ID);
    await plantCopies(OTHER_DECISION_ID);
    const before = await readCopies(DECISION_ID);
    const neighbour = await readCopies(OTHER_DECISION_ID);
    for (const store of copyStores) {
      for (const { name } of copyColumns(store)) {
        expect(
          before
            .get(store.name)
            ?.some((row) => row[name] !== null && row[name] !== undefined),
          `${store.name}.${name}`,
        ).toBe(true);
      }
    }
    await db
      .update(caseLawDecisions)
      .set({
        metadata: {
          title: STAMP,
          nested: { note: STAMP },
          sheetNumber: "91",
          czIsir: {
            courtCode: "KSBR",
            fileMark: "INS 91/2024",
            parties: STAMP,
          },
          ingestion: { sourceTier: "detail", dumpHash: DIGEST, label: STAMP },
        },
        documentUrl: STAMP,
        sourceUrl: STAMP,
        slug: STAMP,
        nssRegistryAnnotation: STAMP,
        nssRegistryReferral: STAMP,
        nssRegistryAgainstCases: STAMP,
      })
      .where(eq(caseLawDecisions.id, DECISION_ID));
    if (event === "erasure") {
      await erase();
    } else {
      const result = await withdrawCaseLawDecisionDocument({
        scopedDb,
        decisionId: DECISION_ID,
        reason: "Nové znění",
        removal:
          event === "parse"
            ? DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT
            : DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
      });
      expect(result.unwrap().type).toBe("withdrawn");
    }
    const after = await readCopies(DECISION_ID);
    for (const { name } of copyStores) {
      const keep = before.get(name)?.filter((row) => {
        if (event === "parse") {
          return !name.startsWith("case_law_search_");
        }
        if (event === "erasure") {
          return false;
        }
        return (
          name === "case_law_decision_judges" ||
          (row["origin"] === "human-review" &&
            (!Object.hasOwn(row, "evidence_quote") ||
              row["evidence_quote"] === null))
        );
      });
      expect(after.get(name), name).toEqual(keep);
    }
    expect(await readCopies(OTHER_DECISION_ID)).toEqual(neighbour);
    const [row] = await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, DECISION_ID));
    if (event === "parse") {
      expect(row?.metadata?.["title"]).toBe(STAMP);
      expect(row?.textWithdrawnAt).toBeNull();
      return;
    }
    expect(row?.metadata).toEqual({
      sheetNumber: "91",
      czIsir: { courtCode: "KSBR", fileMark: "INS 91/2024" },
      ...(event === "withdrawal" && {
        ingestion: { sourceTier: "detail", dumpHash: DIGEST },
      }),
    });
    if (event === "erasure") {
      expect(Bun.inspect(row)).not.toContain(STAMP);
    }
    const counts = await client.query(
      "SELECT decision_count FROM case_law_statute_citation_counts",
    );
    expect(counts.rows).toEqual([{ decision_count: 1 }, { decision_count: 1 }]);
    await runExclusiveCitationGraphTransaction(scopedDb, async (tx) => {
      await lockCaseLawDecisionRowsForRemoval({
        tx,
        decisionIds: [DECISION_ID],
      });
      await writeDecisionResolution(tx, [DECISION_ID], async (rowTx) => {
        expect(await clearMarkedDecisionTx(rowTx, DECISION_ID, event)).toBe(0);
        return { value: undefined, written: writtenDecisions([]) };
      });
    });
  },
);

test("identity pointers and the successful redaction record commit together", async () => {
  await db
    .update(caseLawDecisionSourceIdentities)
    .set({ sourceUrl: STAMP })
    .where(eq(caseLawDecisionSourceIdentities.decisionId, DECISION_ID));
  await client.exec(`
    CREATE FUNCTION pg_temp.refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'No entry'; END $$;
    CREATE TRIGGER refuse_audit BEFORE INSERT ON case_law_index_jobs
      FOR EACH ROW WHEN (NEW.operation = 'redact' AND NEW.status = 'succeeded')
      EXECUTE FUNCTION pg_temp.refuse_audit();
  `);
  try {
    expect(getPgErrorCode(await rejectionOf(erase()))).toBe("P0001");
  } finally {
    await client.exec("DROP TRIGGER refuse_audit ON case_law_index_jobs");
  }
  const pointers = async () =>
    await db
      .select({ url: caseLawDecisionSourceIdentities.sourceUrl })
      .from(caseLawDecisionSourceIdentities)
      .where(eq(caseLawDecisionSourceIdentities.decisionId, DECISION_ID));
  expect(await pointers()).toEqual([{ url: STAMP }, { url: STAMP }]);
  expect(await indexJobs()).toEqual([]);
  await erase();
  expect(await pointers()).toEqual([{ url: null }, { url: null }]);
  expect(await indexJobs()).toHaveLength(1);
});

test("a legacy fallback keeps its document fingerprint through repeated erasure", async () => {
  await db
    .update(caseLawDecisions)
    .set({
      sourceDocumentId: null,
      documentUrl: STAMP,
      metadata: { summary: STAMP },
    })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  await db
    .update(caseLawDecisionSourceIdentities)
    .set({ sourceUrl: STAMP })
    .where(eq(caseLawDecisionSourceIdentities.decisionId, DECISION_ID));
  await erase();
  const read = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, DECISION_ID));
  const rows = await read();
  expect(rows.at(0)?.fallbackDocumentHash).toBe("a".repeat(64));
  expect(rows.at(0)?.fallbackContentHash).toHaveLength(64);
  expect(rows.at(0)?.metadata).toEqual({});
  expect(
    await db
      .select({ url: caseLawDecisionSourceIdentities.sourceUrl })
      .from(caseLawDecisionSourceIdentities)
      .where(eq(caseLawDecisionSourceIdentities.decisionId, DECISION_ID)),
  ).toEqual([{ url: null }, { url: null }]);
  await erase();
  expect(await read()).toEqual(rows);
});

test("preview pages drain before the parent and each statement stays bounded", async () => {
  await client.exec(`
    CREATE TEMP TABLE removed_pages (size int);
    CREATE FUNCTION pg_temp.count_page() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO removed_pages SELECT count(*) FROM removed;
      RETURN NULL;
    END $$;
    CREATE TRIGGER count_page AFTER DELETE ON case_law_search_document_preview_passages
      REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.count_page();
    CREATE FUNCTION pg_temp.check_parent() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT FROM case_law_search_document_preview_passages WHERE decision_id = OLD.decision_id)
        THEN RAISE EXCEPTION 'Previews remain'; END IF;
      RETURN OLD;
    END $$;
    CREATE TRIGGER check_parent BEFORE DELETE ON case_law_search_documents
      FOR EACH ROW EXECUTE FUNCTION pg_temp.check_parent();
  `);
  try {
    await db.execute(
      sql`INSERT INTO case_law_search_documents (decision_id) VALUES (${DECISION_ID})`,
    );
    await db.execute(sql`INSERT INTO case_law_search_document_preview_passages
      SELECT ${DECISION_ID}, ${GENERATION}, n, 'výrok', to_tsvector('simple','výrok') FROM generate_series(1,2001) n`);
    await erase();
    expect(
      (
        await client.query(
          "SELECT size FROM removed_pages WHERE size > 0 ORDER BY size",
        )
      ).rows,
    ).toEqual([{ size: 1 }, { size: 1000 }, { size: 1000 }]);
  } finally {
    await client.exec(`
      DROP TRIGGER count_page ON case_law_search_document_preview_passages;
      DROP TRIGGER check_parent ON case_law_search_documents;
    `);
  }
});

const identityFields = new Set([
  "case_number",
  "case_number_type",
  "citation_key",
  "docket_family_key",
  "ecli",
  "court",
  "court_id",
  "country",
  "language",
  "language_group_key",
  "source_document_id",
  "sheet_number",
  "fallback_identity_key",
  "fallback_cohort_key",
  "fallback_publication_hash",
  "fallback_content_hash",
  "fallback_document_hash",
  "source_hash",
  "source_observation_hash",
  "parsed_input_state",
  "source_redistribution",
  "corpus_mirror_status",
  "nss_reporter_number",
  "nss_reporter_year",
  "nss_reporter_issue",
  "nss_registry_case_number",
]);
const withdrawalProvenance = new Set([
  "decision_type",
  "slug",
  "source_url",
  "document_url",
  "nss_keyword_search_code",
  "nss_registry_status",
  "nss_registry_referral_date",
  "source_raw",
  "source_raw_s3_key",
  "source_raw_content_type",
  "source_raw_part_presence",
  "shared_text_rule_versions",
  "indexed_hash",
  "indexed_generation",
]);

test.each(["erasure", "withdrawal"] as const)(
  "decision payload columns have a disposition on %s",
  async (event) => {
    const assignments = new Map<string, SQL>();
    const raw = "case-law/raw/removal/verdikt";
    const pack = "legal-corpus/packs/jurisdiction=CZE/verdikt.stlpack";
    const special: Record<string, SQL> = {
      text_s3_key: sql`${`pack:${pack}@0+16#${DIGEST}`}`,
      normalized_s3_key: sql`${`pack:${pack}@16+16#${DIGEST}`}`,
      ast_s3_key: sql`${`pack:${pack}@32+16#${DIGEST}`}`,
      source_raw_s3_key: sql`${raw}`,
      content_hash: sql`${DIGEST}`,
      indexed_hash: sql`${DIGEST}`,
      extraction_warnings: sql`jsonb_build_array(${STAMP}::text)`,
    };
    for (const column of getTableConfig(caseLawDecisions).columns) {
      if (
        !/^(text|varchar|character varying|jsonb|tsvector|vector)/u.test(
          column.getSQLType(),
        ) ||
        identityFields.has(column.name) ||
        column.name.startsWith("parsed_source_")
      ) {
        continue;
      }
      assignments.set(
        column.name,
        special[column.name] ??
          (column.getSQLType() === "jsonb"
            ? sql`jsonb_build_object('passage', ${STAMP}::text)`
            : sql`${STAMP}`),
      );
    }
    await db.execute(sql`UPDATE case_law_decisions SET ${sql.join(
      [...assignments].map(
        ([key, value]) => sql`${sql.identifier(key)} = ${value}`,
      ),
      sql`, `,
    )}
      WHERE id = ${DECISION_ID}`);
    await db.execute(sql`UPDATE case_law_decisions SET parsed_source_hash = ${DIGEST},
      parsed_source_hash_version = 1, parsed_source_raw_s3_key = ${raw} WHERE id = ${DECISION_ID}`);
    assignments.set("parsed_source_hash", sql`${DIGEST}`);
    assignments.set("parsed_source_raw_s3_key", sql`${raw}`);
    const read = async () =>
      (
        await client.query<Record<string, unknown>>(
          "SELECT * FROM case_law_decisions WHERE id = $1",
          [DECISION_ID],
        )
      ).rows.at(0);
    const before = await read();
    for (const name of assignments.keys()) {
      expect(before?.[name], name).not.toBeNull();
    }
    if (event === "erasure") {
      await erase();
    } else {
      expect(
        (
          await withdrawCaseLawDecisionDocument({
            scopedDb,
            decisionId: DECISION_ID,
            reason: "Doplnění důvodů",
            removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
          })
        ).unwrap().type,
      ).toBe("withdrawn");
    }
    const after = await read();
    for (const name of assignments.keys()) {
      if (event === "withdrawal" && withdrawalProvenance.has(name)) {
        expect(after?.[name], name).toEqual(before?.[name]);
      } else if (name === "metadata") {
        expect(after?.[name]).toEqual({});
      } else {
        expect(after?.[name], name).toEqual(
          name === "extraction_warnings" ? [] : null,
        );
      }
    }
  },
);
