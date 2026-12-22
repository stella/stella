import { describe, expect, test } from "bun:test";
import { getColumns } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { readFileSync } from "node:fs";

import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
} from "@/api/db/schema";
import {
  corpusUploadCleanupDelayMs,
  PACK_MEMBER_POINTER,
  planCorpusUploadIntentCleanup,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { PACK_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";
import { REDACTION_TOMBSTONE_BACKFILL_JOB_ID } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";

const source = readFileSync(
  new URL("case-law-corpus-upload-intents.ts", import.meta.url),
  "utf-8",
);
const lockOwnerSource = readFileSync(
  new URL("../db/aggregate-lock.ts", import.meta.url),
  "utf-8",
);
const cleanupClaimStart = lockOwnerSource.indexOf(
  "export const claimCaseLawCorpusUploadIntentCleanups",
);
const cleanupClaimSource = lockOwnerSource.slice(
  cleanupClaimStart,
  lockOwnerSource.indexOf("\nexport ", cleanupClaimStart + 1),
);
const redactionMigration = readFileSync(
  new URL(
    "../../../drizzle/20260731220000_case_law_redaction_fence/migration.sql",
    import.meta.url,
  ),
  "utf-8",
);
const redactionIndexMigration = readFileSync(
  new URL(
    "../../../drizzle/20260801110000_case_law_redaction_audit_index/migration.sql",
    import.meta.url,
  ),
  "utf-8",
);
const redactionProjectionFenceMigration = readFileSync(
  new URL(
    "../../../drizzle/20260801130000_case_law_redaction_projection_fence/migration.sql",
    import.meta.url,
  ),
  "utf-8",
);
const searchIndexSource = readFileSync(
  new URL("case-law-search-index.ts", import.meta.url),
  "utf-8",
);
const schedulerJobsSource = readFileSync(
  new URL("../scheduler/jobs.ts", import.meta.url),
  "utf-8",
);
const redactionBackfillTask = readFileSync(
  new URL(
    "../scheduler/tasks/case-law-redaction-tombstone-backfill.ts",
    import.meta.url,
  ),
  "utf-8",
);

describe("case-law corpus upload intents", () => {
  test("every pack member kind has the live row pointer its pack ref derives from", () => {
    expect(Object.keys(PACK_MEMBER_POINTER).toSorted()).toEqual(
      [...PACK_MEMBER_KINDS].toSorted(),
    );
    const decisionColumns = Object.values(getColumns(caseLawDecisions));
    expect(
      Object.fromEntries(
        Object.entries(PACK_MEMBER_POINTER).map(([kind, column]) => [
          kind,
          decisionColumns.includes(column) ? column.name : null,
        ]),
      ),
    ).toEqual({
      text: "text_s3_key",
      sections: "normalized_s3_key",
      ast: "ast_s3_key",
      // Not `parsed_source_raw_s3_key`: that is parse provenance.
      raw: "source_raw_s3_key",
    });
  });

  test("retain cleanup ownership without a decision foreign key and scan it bounded", () => {
    const config = getTableConfig(caseLawCorpusUploadIntents);
    const dueIndex = config.indexes.find(
      (index) =>
        index.config.name === "case_law_corpus_upload_intents_cleanup_due_idx",
    );
    const activeIndex = config.indexes.find(
      (index) =>
        index.config.name ===
        "case_law_corpus_upload_intents_active_decision_uidx",
    );
    const activeLeaseIndex = config.indexes.find(
      (index) =>
        index.config.name === "case_law_corpus_upload_intents_active_lease_idx",
    );

    expect(config.foreignKeys).toHaveLength(0);
    expect(
      dueIndex?.config.columns.map((column) =>
        "name" in column ? column.name : undefined,
      ),
    ).toEqual(["next_cleanup_at", "id"]);
    expect(config.policies.map((policy) => policy.name)).toEqual([
      "case_law_ingestion_access",
    ]);
    expect(activeIndex?.config.unique).toBe(true);
    expect(
      activeIndex?.config.columns.map((column) =>
        "name" in column ? column.name : undefined,
      ),
    ).toEqual(["decision_id"]);
    expect(config.columns.map((column) => column.name)).toContain(
      "lease_expires_at",
    );
    expect(
      activeLeaseIndex?.config.columns.map((column) =>
        "name" in column ? column.name : undefined,
      ),
    ).toEqual(["lease_expires_at", "id"]);
  });

  test("uses a discriminated active-to-cleanup lifecycle with capped retries", () => {
    expect(CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS).toEqual({
      ACTIVE: "active",
      CLEANUP: "cleanup",
    });
    expect(corpusUploadCleanupDelayMs(0)).toBe(60_000);
    expect(corpusUploadCleanupDelayMs(1)).toBe(120_000);
    expect(corpusUploadCleanupDelayMs(100)).toBe(24 * 60 * 60 * 1000);
    expect(source).toContain("await claimCaseLawCorpusUploadIntentCleanups({");
    expect(cleanupClaimSource).toMatch(
      /\.orderBy\(\s*asc\(\s*sql`COALESCE\(\$\{intents\.nextCleanupAt\}, \$\{intents\.leaseExpiresAt\}\)`/u,
    );
    expect(cleanupClaimSource).toContain(".limit(limit)");
    expect(cleanupClaimSource).toContain("skipLocked: true");
  });

  test("reads no clock of its own for a lease or a cleanup time", () => {
    const workerClock = /new Date\(|Date\.now\(|Temporal\.Now/u;
    expect(source).not.toMatch(workerClock);
    expect(cleanupClaimSource).not.toMatch(workerClock);
  });

  test("locks and preflights before the repoint, and records the pack with it", () => {
    const sharedLock = source.indexOf(
      "await shareUnredactedCaseLawDecisionRows(",
    );
    const exclusiveLock = source.indexOf(
      "await lockCaseLawDecisionRows({ tx, decisionIds: [decisionId] })",
    );
    const reservationLock = source.indexOf(
      "await lockCaseLawCorpusUploadIntentRows({",
      exclusiveLock,
    );
    const preflight = source.indexOf("await preflight(tx)");
    const apply = source.indexOf("await apply({");
    // The repoint's own record, not a staged insert's settle elsewhere.
    const packRefs = source.indexOf("await recordCorpusPackRefsTx(", apply);
    const intentRemoved = source.indexOf(
      ".delete(caseLawCorpusUploadIntents)",
      packRefs,
    );

    expect(sharedLock).toBeGreaterThan(-1);
    expect(exclusiveLock).toBeGreaterThan(sharedLock);
    expect(reservationLock).toBeGreaterThan(exclusiveLock);
    expect(preflight).toBeGreaterThan(reservationLock);
    expect(apply).toBeGreaterThan(preflight);
    // The pack reference and the pointer it describes commit together, so a
    // pack can never be released while a row still reaches into it.
    expect(packRefs).toBeGreaterThan(apply);
    expect(intentRemoved).toBeGreaterThan(packRefs);
    expect(source).toContain("if (!own && row.leaseRemainingMs > 0) {");
  });

  test("asks whether a pack is live in one statement, so one snapshot", () => {
    // A settle records its pack reference and drops its reservation in one
    // commit. Two reads could fall either side of it and each miss the pack,
    // which cleanup would then delete under a committed row.
    const liveness = source.slice(
      source.indexOf("const referencedPackKeysTx"),
      source.indexOf("export const isCorpusObjectInUseTx"),
    );
    expect(liveness).toContain("let merged = unionAll(first, second);");
    expect(liveness).toContain("merged = unionAll(first, query);");
    expect(liveness).toContain("const rows = await merged;");
    expect(liveness.match(/await /gu)).toHaveLength(1);
    // The cleanup and the holds ask it, and nobody asks the table alone.
    expect(source.match(/await referencedPackKeysTx\(/gu)).toHaveLength(2);
    expect(source).not.toContain(".from(caseLawCorpusPackRefs)");
  });

  test("keeps rollout tombstones synchronous and historical repair bounded", () => {
    expect(redactionMigration).toContain(
      "CREATE TRIGGER case_law_decisions_legacy_redaction_fence",
    );
    expect(redactionMigration).toContain(
      "cannot restore a historically redacted case-law payload",
    );
    expect(redactionMigration).toContain(
      `redaction_audit."operation" = 'redact'`,
    );
    expect(redactionMigration).not.toContain("WITH redactions AS (");
    expect(redactionIndexMigration).toContain(
      'CREATE INDEX CONCURRENTLY "case_law_index_jobs_redaction_decision_idx"',
    );
    expect(redactionProjectionFenceMigration).toContain("FOR SHARE");
    expect(redactionProjectionFenceMigration).toContain(
      "cannot write a search projection for a redacted case-law decision",
    );
    expect(searchIndexSource).toMatch(
      /await lockCaseLawDecisionRows\(\{\s*tx,\s*decisionIds: \[decision\.id\],\s*strength: "share",\s*\}\);\s*const writableDecision = await tx/u,
    );
    expect(schedulerJobsSource).toContain(
      "id: REDACTION_TOMBSTONE_BACKFILL_JOB_ID",
    );
    expect(REDACTION_TOMBSTONE_BACKFILL_JOB_ID).toBe(
      "caseLaw.backfillRedactionTombstones.v3",
    );
    expect(redactionBackfillTask).toContain(
      "v.maxValue(REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE)",
    );
    expect(redactionBackfillTask).toContain(".limit(pageSize)");
    expect(redactionBackfillTask).not.toContain(
      "isNull(caseLawDecisions.fulltext)",
    );
    expect(redactionBackfillTask).toContain(
      "await enqueueStoredCaseLawCorpusKeyCleanupsTx(",
    );
    expect(redactionBackfillTask).toContain("fulltext: null");
    expect(redactionBackfillTask).toContain("textS3Key: null");
    expect(redactionBackfillTask).toContain(
      "caseLawSearchDocuments.decisionId, decisionIds",
    );
    const tombstoneUpdate = redactionBackfillTask.indexOf(
      ".update(caseLawDecisions)",
    );
    const searchProjectionDelete = redactionBackfillTask.indexOf(
      ".delete(caseLawSearchDocuments)",
    );
    const cleanupOwnership = redactionBackfillTask.indexOf(
      "await enqueueStoredCaseLawCorpusKeyCleanupsTx(",
    );
    const checkpoint = redactionBackfillTask.indexOf("cursor: lastDecisionId,");
    expect(tombstoneUpdate).toBeGreaterThan(-1);
    expect(searchProjectionDelete).toBeGreaterThan(-1);
    expect(cleanupOwnership).toBeGreaterThan(-1);
    expect(searchProjectionDelete).toBeGreaterThan(cleanupOwnership);
    expect(tombstoneUpdate).toBeGreaterThan(cleanupOwnership);
    expect(tombstoneUpdate).toBeGreaterThan(searchProjectionDelete);
    expect(checkpoint).toBeGreaterThan(tombstoneUpdate);
  });

  test("never deletes a key owned by a live row or active upload", () => {
    const keys = {
      astKey: "ast",
      sectionsKey: "sections",
      textKey: "text",
      packKey: null,
    };
    const keyList = [keys.astKey, keys.sectionsKey, keys.textKey];
    const unreferenced = {
      currentKeys: new Set<string>(),
      activeKeys: new Set<string>(),
      referencedPackKeys: new Set<string>(),
    };
    const currentKeySubsets = [
      [],
      [keys.astKey],
      [keys.sectionsKey],
      [keys.textKey],
      [keys.astKey, keys.sectionsKey],
      [keys.astKey, keys.textKey],
      [keys.sectionsKey, keys.textKey],
      keyList,
    ];

    for (const subset of currentKeySubsets) {
      const currentKeys = new Set(subset);
      const plan = planCorpusUploadIntentCleanup(keys, {
        ...unreferenced,
        currentKeys,
      });
      expect(plan).toEqual({
        type: "release",
        addresses: [keys.textKey, keys.sectionsKey, keys.astKey].filter(
          (key) => !currentKeys.has(key),
        ),
      });
    }

    for (const activeKey of keyList) {
      expect(
        planCorpusUploadIntentCleanup(keys, {
          ...unreferenced,
          activeKeys: new Set([activeKey]),
        }),
      ).toEqual({ type: "defer" });
    }
  });

  test("never releases a reservation inside a pack something still references", () => {
    const packKey = "legal-corpus/packs/jurisdiction=SVK/abc.stlpack";
    const intent = {
      astKey: `pack:${packKey}@0+10#${"a".repeat(64)}`,
      sectionsKey: `pack:${packKey}@10+10#${"b".repeat(64)}`,
      textKey: `pack:${packKey}@20+10#${"c".repeat(64)}`,
      packKey,
    };
    const liveness = {
      currentKeys: new Set<string>(),
      activeKeys: new Set<string>(),
      referencedPackKeys: new Set([packKey]),
    };

    // The reservation's own addresses are claimed by nobody, but another
    // decision of the same batch still reaches into this pack, so the object
    // stays. The row goes either way: a reservation with nothing to reclaim
    // that kept its row would be retried for ever.
    expect(planCorpusUploadIntentCleanup(intent, liveness)).toEqual({
      type: "release",
      addresses: [],
    });
    // Nothing reaches into the pack any more, so the object is this
    // reservation's to delete.
    expect(
      planCorpusUploadIntentCleanup(intent, {
        ...liveness,
        referencedPackKeys: new Set(),
      }),
    ).toEqual({ type: "release", addresses: [packKey] });
  });
});
