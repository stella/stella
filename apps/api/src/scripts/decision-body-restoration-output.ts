import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import { validateRestorationPlanLocations } from "@/api/scripts/decision-body-restoration-paths";
import {
  planDecisionBodyRestoration,
  RESTORATION_COUNT_BASIS,
  RESTORATION_PLAN_HOLDER_CAP,
  RESTORATION_PLAN_READ_BUDGETS,
  restorationDigest,
  type RestorationManifestEntry,
  restorationManifestSchema,
  type RestorationObservation,
  type RestorationObservationConflict,
  RestorationPlanError,
  type RestorationPlanReader,
} from "@/api/scripts/decision-body-restoration-plan";
import type { RestorationCodeProvenance } from "@/api/scripts/decision-body-restoration-provenance";

/** Version evidence is a plan admission policy, enforced at the command boundary. */
const readVersionedSchema = async (reader: RestorationPlanReader) => {
  const snapshot = await reader.schemaRevision();
  if (snapshot.rowCount === 0) {
    throw new RestorationPlanError({
      message:
        "Applied migration ledger is empty; refusing an unversioned plan",
    });
  }
  return snapshot;
};

type ManifestPageObservation = {
  manifestDecisionId: string;
  observation: RestorationObservation;
};

const rememberConsistentPage = (
  pages: Map<string, ManifestPageObservation>,
  observation: RestorationObservation,
  manifestDecisionId: string,
): RestorationObservationConflict | null => {
  const previous = pages.get(observation.id);
  if (
    previous !== undefined &&
    !isDeepStrictEqual(previous.observation, observation)
  ) {
    return {
      repeatedPageId: observation.id,
      firstManifestDecisionId: previous.manifestDecisionId,
      conflictingManifestDecisionId: manifestDecisionId,
    };
  }
  if (previous === undefined) {
    pages.set(observation.id, { manifestDecisionId, observation });
  }
  return null;
};

const refuseConflictingPage = async ({
  conflict,
  outputDirectory,
  manifestSha256,
  codeProvenance,
}: {
  conflict: RestorationObservationConflict;
  outputDirectory: string;
  manifestSha256: string;
  codeProvenance: RestorationCodeProvenance;
}): Promise<never> => {
  const receipt = {
    schemaVersion: 1,
    mode: "plan",
    outcome: "inconsistent-page-observations",
    manifestSha256,
    codeProvenance,
    conflict,
  };
  await writeFile(
    path.join(outputDirectory, "refusal.json"),
    JSON.stringify(
      {
        ...receipt,
        receiptSha256: restorationDigest(JSON.stringify(receipt)),
      },
      null,
      2,
    ),
    { flag: "wx", mode: 0o600 },
  );
  throw new RestorationPlanError({
    message: "A repeated page changed between independent observations",
    reason: "inconsistent-page-observations",
    conflict,
  });
};

const collectRestorationPlans = async ({
  entries,
  reader,
  outputDirectory,
  manifestSha256,
  codeProvenance,
}: {
  entries: readonly RestorationManifestEntry[];
  reader: RestorationPlanReader;
  outputDirectory: string;
  manifestSha256: string;
  codeProvenance: RestorationCodeProvenance;
}) => {
  const collected: {
    entry: RestorationManifestEntry;
    draft: Awaited<ReturnType<typeof planDecisionBodyRestoration>>;
  }[] = [];
  const observedPages = new Map<string, ManifestPageObservation>();
  for (const entry of entries) {
    const draft = await planDecisionBodyRestoration(entry, reader);
    if ("pages" in draft) {
      for (const { observation } of draft.pages) {
        const conflict = rememberConsistentPage(
          observedPages,
          observation,
          entry.decisionId,
        );
        if (conflict !== null) {
          await refuseConflictingPage({
            conflict,
            outputDirectory,
            manifestSha256,
            codeProvenance,
          });
        }
      }
    }
    collected.push({
      entry,
      draft,
    });
  }
  return collected;
};

/** The CLI's actual validation, receipt loop and summary; no production writer. */
export const runRestorationPlan = async ({
  manifestPath: input,
  outputDirectory: output,
  createReader,
  codeProvenance,
}: {
  manifestPath: string;
  outputDirectory: string;
  createReader: () => Promise<RestorationPlanReader>;
  codeProvenance: RestorationCodeProvenance;
}) => {
  const { manifestPath, outputDirectory } =
    await validateRestorationPlanLocations(input, output);
  const inputStat = await stat(manifestPath);
  if (!inputStat.isFile() || inputStat.size > 4 * 1024 * 1024) {
    throw new RestorationPlanError({
      message: "Manifest must be a regular file of at most 4 MiB",
    });
  }
  const bytes = await readFile(manifestPath);
  if (bytes.length > 4 * 1024 * 1024) {
    throw new RestorationPlanError({ message: "Manifest exceeds 4 MiB" });
  }
  const entries = v.parse(
    restorationManifestSchema,
    JSON.parse(bytes.toString("utf-8")),
  );
  const manifestSha256 = restorationDigest(bytes.toString("utf-8"));
  const reader = await createReader();
  const schemaRevisionStart = await readVersionedSchema(reader);
  await mkdir(outputDirectory, { mode: 0o700 });
  const outcomeCounts = new Map<string, number>();
  const plannedPages = new Map<
    string,
    {
      pointers: (string | null)[];
      uploads: string[];
      counts: Record<string, number>;
      hasReadableStoredText: boolean;
    }
  >();
  let publisherRequests = 0;
  const collected = await collectRestorationPlans({
    entries,
    reader,
    outputDirectory,
    manifestSha256,
    codeProvenance,
  });
  const schemaRevisionEnd = await readVersionedSchema(reader);
  const unchanged =
    JSON.stringify(schemaRevisionStart) === JSON.stringify(schemaRevisionEnd);
  const readConsistency = {
    type: "schema-lane-per-transaction" as const,
    migrationConsistentAcrossPlan: false as const,
    countBasis: RESTORATION_COUNT_BASIS,
    admission: {
      type: "nonblocking-try-with-retries" as const,
      retryBudgetMs: RESTORATION_PLAN_READ_BUDGETS.laneWaitMs,
      hardWallClockDeadline: false as const,
      slowAttemptMayOutliveRetryBudget: true as const,
    },
    serverTimeoutMs: {
      statement: RESTORATION_PLAN_READ_BUDGETS.statementTimeoutMs,
      transaction: RESTORATION_PLAN_READ_BUDGETS.transactionTimeoutMs,
      idleInTransaction:
        RESTORATION_PLAN_READ_BUDGETS.idleInTransactionTimeoutMs,
      ordinaryLock: RESTORATION_PLAN_READ_BUDGETS.lockTimeoutMs,
    },
    holderLimit: {
      perDecision: RESTORATION_PLAN_HOLDER_CAP,
      basis: "provisional-unmeasured" as const,
    },
    grantedReadTransactionUpperBound:
      3 + entries.length * (10 + 3 * RESTORATION_PLAN_HOLDER_CAP),
    ledgerObservation: unchanged
      ? ("unchanged" as const)
      : ("changed" as const),
    schemaRevisionStart,
    schemaRevisionEnd,
  };
  // Publish no proposal until both ledger observations are known. No database
  // transaction spans evidence reads or private filesystem writes.
  for (const { entry, draft } of collected) {
    const plan = unchanged
      ? draft
      : {
          schemaVersion: 1,
          input: entry,
          observed: draft.observed,
          outcome: "schema-drift" as const,
        };
    const receipt = {
      manifestSha256,
      codeProvenance,
      ...plan,
      readConsistency,
    };
    await writeFile(
      path.join(outputDirectory, `${entry.decisionId}.json`),
      JSON.stringify(
        {
          ...receipt,
          receiptSha256: restorationDigest(JSON.stringify(receipt)),
        },
        null,
        2,
      ),
      { flag: "wx", mode: 0o600 },
    );
    outcomeCounts.set(plan.outcome, (outcomeCounts.get(plan.outcome) ?? 0) + 1);
    if ("pages" in plan) {
      publisherRequests += plan.cost.publisherRequestsFirstAttempt;
      for (const { observation: row } of plan.pages) {
        // All repeated observations were compared before any receipt write.
        if (plannedPages.has(row.id)) {
          continue;
        }
        plannedPages.set(row.id, {
          pointers: row.pointers,
          uploads: row.uploadPointers,
          counts: row.counts,
          hasReadableStoredText: row.published && row.payloadAddressPresent,
        });
      }
    }
  }
  const pointers = new Set(
    [...plannedPages.values()].flatMap((page) => [
      ...page.pointers.filter((key) => key !== null),
      ...page.uploads,
    ]),
  );
  const derivedCounts = new Map<string, number>();
  for (const page of plannedPages.values()) {
    for (const [kind, count] of Object.entries(page.counts)) {
      derivedCounts.set(kind, (derivedCounts.get(kind) ?? 0) + count);
    }
  }
  const derivedRowsByKind = Object.fromEntries(derivedCounts);
  const outcomes = Object.fromEntries(outcomeCounts);
  const summary = {
    schemaVersion: 1,
    mode: "plan",
    manifestSha256,
    codeProvenance,
    readConsistency,
    entries: entries.length,
    outcomes,
    productionWrites: 0,
    publisherRequestsDuringPlan: 0,
    distinctAffectedPagesStatus:
      "potential-upper-bound-reader-projection-unverified",
    distinctAffectedPages: [...plannedPages.values()].filter(
      (page) => page.hasReadableStoredText,
    ).length,
    distinctRowsNeedingCleanup: plannedPages.size,
    derivedRowsByKind,
    derivedRowCountBasis: RESTORATION_COUNT_BASIS,
    standaloneObjectDeleteUpperBound: [...pointers].filter(
      (key) => reader.pointerKind(key) === "object",
    ).length,
    packedMemberTombstoneUpperBound: [...pointers].filter(
      (key) => reader.pointerKind(key) === "packed",
    ).length,
    derivedRowDeleteUpperBound: [...plannedPages.values()].reduce(
      (sum, page) =>
        sum + Object.values(page.counts).reduce((a, b) => a + b, 0),
      0,
    ),
    publisherRequestsFirstAttempt: publisherRequests,
    requestStartLowerBoundMs: publisherRequests * reader.requestIntervalMs,
    holderRefillRequests: "requires-holder-adapter-review",
    companionBodies: "require-independent-opening-review",
    searchResponseCacheWindowSeconds: 30,
    applySupported: false,
  };
  await writeFile(
    path.join(outputDirectory, "summary.json"),
    JSON.stringify(summary, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  return summary;
};
