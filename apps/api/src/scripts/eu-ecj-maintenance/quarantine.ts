import { Result } from "better-result";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { isPlainTextQuarantineSourceDocumentId } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sha256Hex } from "@stll/sha256/bun";

import { caseLawDecisions } from "@/api/db/schema";
import {
  ECJ_LANGUAGES,
  type EcjCelexVariant,
  ecjSourceDocumentId,
  isValidCelex,
  reparseEcjQuarantine,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_RETRY_REASON } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { decisionRecoveryRowFingerprint } from "@/api/handlers/case-law/ingestion/pipeline/recovery-fence";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { DecisionRecoveryFence } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { storedObservationIsListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import {
  fenceCaseLawSourceTransactions,
  maintenanceRawUploadAdmission,
  runTipDecisionStep,
  withTipAttemptJournal,
  writtenForTipSettlement,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import type {
  Journal,
  MaintenanceJournalError,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";

const digest = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));
const receiptKey = "_stellaQuarantineReplay";
const quarantineCandidate = v.strictObject({
  id: v.pipe(v.string(), v.uuid()),
  identity: v.string(),
  rawDigest: digest,
  rowFingerprint: digest,
});

export const quarantinePlanSchema = v.strictObject({
  version: v.literal(1),
  celex: v.pipe(v.string(), v.check(isValidCelex)),
  candidates: v.pipe(
    v.array(quarantineCandidate),
    v.maxLength(ECJ_LANGUAGES.length),
    v.check(
      (rows) =>
        new Set(rows.map(({ identity }) => identity)).size === rows.length,
    ),
  ),
});

export type QuarantinePlan = v.InferOutput<typeof quarantinePlanSchema>;
type QuarantineCandidate = QuarantinePlan["candidates"][number];
const receiptSchema = v.object({
  planDigest: digest,
  payloadDigest: digest,
  observationOrder: v.string(),
});

type QuarantineOptions = {
  celex: string;
  sourceId: SafeId<"caseLawSource">;
  ingestionDb: CaseLawIngestionHandle;
  maxVariants: number;
  signal: AbortSignal;
  healthy: () => Promise<boolean>;
  journal: Journal;
} & (
  | { mode: "plan" }
  | {
      mode: "apply";
      plan: QuarantinePlan;
      lease: CaseLawSourceIngestionLease;
      cleanupDb: CaseLawIngestionHandle;
      onSettlementFailure: (error: MaintenanceJournalError) => void;
      recoverDecision?: typeof processRecoveredDecision;
    }
);

const attemptQuarantineWrite = async (
  options: Extract<QuarantineOptions, { mode: "apply" }>,
  variant: EcjCelexVariant,
  input: Parameters<typeof processRecoveredDecision>[0]["input"],
  proof: {
    fence: DecisionRecoveryFence;
    planDigest: string;
    payloadDigest: string;
  },
) => {
  const { ingestionDb, journal, lease, signal, sourceId } = options;
  const recover = options.recoverDecision ?? processRecoveredDecision;
  const resolveSource = createSourceContractResolver(ingestionDb);
  return await withTipAttemptJournal({
    journal,
    onSettlementFailure: options.onSettlementFailure,
    readWritten: writtenForTipSettlement(options.cleanupDb, lease),
    ingest: async (_variant, identifyWrite, evidence) => {
      await lease.beforeDatabaseMark();
      signal.throwIfAborted();
      const observationOrder = await allocateSourceObservationOrder({
        sourceId,
        scopedDb: ingestionDb,
        leaseToken: lease.leaseToken,
      });
      identifyWrite(observationOrder);
      // The row transaction records which plan and payload this observation promoted.
      const metadata = toPlainTextMetadataObject({
        [receiptKey]: {
          planDigest: proof.planDigest,
          payloadDigest: proof.payloadDigest,
          observationOrder: observationOrder.toString(),
        },
      });
      if (metadata.isErr()) {
        return { type: "pipeline-failed", reason: metadata.error.reason };
      }
      return await runTipDecisionStep(
        signal,
        async () =>
          await recover(
            {
              input: {
                ...input,
                metadata: { ...input.metadata, ...metadata.value },
              },
              sourceId,
              scopedDb: fenceCaseLawSourceTransactions(
                ingestionDb,
                lease,
                evidence.recordLeaseRefusal,
              ),
              rawUploadAdmission: maintenanceRawUploadAdmission(
                lease,
                evidence,
              ),
              observedAt: new Date(),
              observationOrder,
              signal,
              s3Policy: { mode: "maintenance-strict", signal },
              fence: proof.fence,
            },
            resolveSource,
          ),
      );
    },
    work: async (attempt) => await attempt(variant),
  });
};

const readQuarantineRows = async (
  ingestionDb: CaseLawIngestionHandle,
  sourceId: SafeId<"caseLawSource">,
  identities: string[],
  scope: { maxVariants: number; quarantinedOnly: boolean },
) =>
  await ingestionDb((tx) =>
    // sql-perf-allow: bounded by one source and at most 24 exact indexed source document IDs
    tx
      .select({
        id: caseLawDecisions.id,
        sourceDocumentId: caseLawDecisions.sourceDocumentId,
        language: caseLawDecisions.language,
        caseNumber: caseLawDecisions.caseNumber,
        court: caseLawDecisions.court,
        ecli: caseLawDecisions.ecli,
        decisionDate: caseLawDecisions.decisionDate,
        decisionType: caseLawDecisions.decisionType,
        sourceUrl: caseLawDecisions.sourceUrl,
        documentUrl: caseLawDecisions.documentUrl,
        sourceRaw: caseLawDecisions.sourceRaw,
        sourceRawContentType: caseLawDecisions.sourceRawContentType,
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        sourceHash: caseLawDecisions.sourceHash,
        sourceHashVersion: caseLawDecisions.sourceHashVersion,
        sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
        rowFingerprint: decisionRecoveryRowFingerprint(),
        metadata: caseLawDecisions.metadata,
        published: publishedCaseLawDecisionFor(caseLawDecisions),
        holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
        quarantined: storedObservationIsListingOnly(caseLawDecisions.metadata),
        matchingCount: sql<number>`(count(*) over ())::int`,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          inArray(caseLawDecisions.sourceDocumentId, identities),
          isNull(caseLawDecisions.redactedAt),
          scope.quarantinedOnly
            ? and(
                sql`${caseLawDecisions.caseNumber} ~ '^plaintext-quarantine:[0-9a-f]{64}$'`,
                storedObservationIsListingOnly(caseLawDecisions.metadata),
              )
            : undefined,
        ),
      )
      .orderBy(caseLawDecisions.sourceDocumentId)
      .limit(scope.maxVariants),
  );

type QuarantineRow = Awaited<ReturnType<typeof readQuarantineRows>>[number];

const matchesQuarantine = (
  row: QuarantineRow,
  candidate: QuarantineCandidate,
) =>
  row.id === candidate.id &&
  row.rowFingerprint === candidate.rowFingerprint &&
  row.quarantined === true &&
  isPlainTextQuarantineSourceDocumentId(row.caseNumber);

const hasPromotionReceipt = (
  row: QuarantineRow,
  candidate: QuarantineCandidate,
  planDigest: string,
) => {
  const receipt = v.safeParse(receiptSchema, row.metadata?.[receiptKey]);
  return (
    row.id === candidate.id &&
    row.published === true &&
    row.holdsDocument === true &&
    !isPlainTextQuarantineSourceDocumentId(row.caseNumber) &&
    receipt.success &&
    receipt.output.planDigest === planDigest &&
    receipt.output.payloadDigest === candidate.rawDigest &&
    receipt.output.observationOrder === row.sourceObservationOrder?.toString()
  );
};

const parseRetainedQuarantine = (
  row: QuarantineRow,
  identity: string,
  raw: Uint8Array,
) => {
  const replay = reparseEcjQuarantine({
    raw,
    contentType: row.sourceRawContentType,
    sourceDocumentId: identity,
    caseNumber: row.caseNumber,
    language: row.language,
    court: row.court,
    ecli: row.ecli,
    decisionDate: row.decisionDate,
    decisionType: row.decisionType,
    sourceUrl: row.sourceUrl,
    documentUrl: row.documentUrl,
    metadata: {},
  });
  if (replay.type === "rejected") {
    return Result.err(replay.rejection);
  }
  const decision = replay.result;
  if (decision.plainTextOutcome.type === "item_build_failed") {
    return Result.err(decision.plainTextOutcome.error.reason);
  }
  return decision.sourceDocumentId === identity &&
    decision.isListingOnly !== true &&
    decision.plainTextOutcome.type === "accepted"
    ? Result.ok(decision)
    : Result.err("document-or-identity");
};

const readQuarantineRaw = async (row: QuarantineRow, signal: AbortSignal) => {
  const raw =
    row.sourceRawS3Key === null
      ? Result.ok(
          row.sourceRaw === null
            ? null
            : new TextEncoder().encode(row.sourceRaw),
        )
      : await readStoredRawFromS3(row.sourceRawS3Key, undefined, signal, {
          mode: "maintenance-strict",
          signal,
        });
  signal.throwIfAborted();
  if (raw.isErr()) {
    return Result.err("raw-read-failed");
  }
  return raw.value === null ? Result.err("raw-missing") : Result.ok(raw.value);
};

type QuarantinePlanOptions = Extract<QuarantineOptions, { mode: "plan" }>;
type QuarantineApplyOptions = Extract<QuarantineOptions, { mode: "apply" }>;

const planQuarantine = async (
  options: QuarantinePlanOptions,
  identities: string[],
) => {
  const { celex, ingestionDb, sourceId, maxVariants, signal, healthy } =
    options;
  const rows = await readQuarantineRows(ingestionDb, sourceId, identities, {
    maxVariants,
    quarantinedOnly: true,
  });
  signal.throwIfAborted();
  // The window count is evaluated before LIMIT in the same statement.
  const count = rows[0]?.matchingCount ?? 0;
  if (count > maxVariants) {
    return { type: "quarantine-plan-over-cap", count, maxVariants } as const;
  }
  const candidates: QuarantineCandidate[] = [];
  const failures: { identity: string; reason: string }[] = [];
  for (const row of rows) {
    const identity = row.sourceDocumentId;
    if (identity === null) {
      continue;
    }
    signal.throwIfAborted();
    if (!(await healthy())) {
      return { type: "held", reason: "load" } as const;
    }
    const raw = await readQuarantineRaw(row, signal);
    if (raw.isErr()) {
      failures.push({ identity, reason: raw.error });
      continue;
    }
    const parsed = parseRetainedQuarantine(row, identity, raw.value);
    if (parsed.isErr()) {
      failures.push({ identity, reason: parsed.error });
      continue;
    }
    candidates.push({
      id: row.id,
      identity,
      rawDigest: sha256Hex(raw.value),
      rowFingerprint: row.rowFingerprint,
    });
  }
  return {
    type: "quarantine-planned",
    plan: { version: 1, celex, candidates },
    attempted: rows.length,
    failures,
  } as const;
};

const planChanged = (reason: string) =>
  ({ type: "plan-changed", reason }) as const;

const applyCandidate = async ({
  options,
  candidate,
  variant,
  row,
  planDigest,
}: {
  options: QuarantineApplyOptions;
  candidate: QuarantineCandidate;
  variant: EcjCelexVariant;
  row: QuarantineRow | undefined;
  planDigest: string;
}) => {
  const { ingestionDb, sourceId, signal } = options;
  if (row === undefined) {
    return planChanged("row-missing");
  }
  if (hasPromotionReceipt(row, candidate, planDigest)) {
    return { type: "already-promoted" } as const;
  }
  if (!matchesQuarantine(row, candidate)) {
    return planChanged("row-changed");
  }

  const raw = await readQuarantineRaw(row, signal);
  if (raw.isErr()) {
    return planChanged(raw.error);
  }
  if (sha256Hex(raw.value) !== candidate.rawDigest) {
    return planChanged("stored-payload-changed");
  }
  const decision = parseRetainedQuarantine(row, candidate.identity, raw.value);
  if (decision.isErr()) {
    return planChanged(decision.error);
  }
  if (!(await options.healthy())) {
    return { type: "held" } as const;
  }
  const outcome = await attemptQuarantineWrite(
    options,
    variant,
    { ...decision.value, sourceRawBytes: raw.value },
    {
      planDigest,
      payloadDigest: candidate.rawDigest,
      fence: {
        decisionId: row.id,
        sourceDocumentId: candidate.identity,
        sourceHash: row.sourceHash,
        sourceHashVersion: row.sourceHashVersion,
        sourceRawS3Key: row.sourceRawS3Key,
        sourceObservationOrder: row.sourceObservationOrder,
        rowFingerprint: row.rowFingerprint,
        quarantineCaseNumber: row.caseNumber,
      },
    },
  );
  signal.throwIfAborted();
  const reason =
    outcome.type === "pipeline-failed" ? outcome.reason : outcome.type;
  if (
    outcome.type !== "processed" &&
    reason !== PROCESS_DECISION_RETRY_REASON.CONTENTION
  ) {
    return { type: "failed", reason } as const;
  }

  const [current] = await readQuarantineRows(
    ingestionDb,
    sourceId,
    [candidate.identity],
    {
      maxVariants: 1,
      quarantinedOnly: false,
    },
  );
  if (
    current !== undefined &&
    hasPromotionReceipt(current, candidate, planDigest)
  ) {
    return {
      type: outcome.type === "processed" ? "promoted" : "already-promoted",
    } as const;
  }
  if (
    outcome.type !== "processed" &&
    (current === undefined || !matchesQuarantine(current, candidate))
  ) {
    return planChanged("row-changed-during-apply");
  }
  return {
    type: "failed",
    reason: outcome.type === "processed" ? "promotion-unverified" : reason,
  } as const;
};

const applyQuarantine = async (
  options: QuarantineApplyOptions,
  identities: ReadonlyMap<string, EcjCelexVariant["language"]>,
) => {
  const { celex, ingestionDb, sourceId, maxVariants, signal, plan, journal } =
    options;
  const count = plan.candidates.length;
  if (count > maxVariants) {
    return { type: "quarantine-plan-over-cap", count, maxVariants } as const;
  }
  const selected = plan.candidates
    .map(({ identity }) => identity)
    .filter((identity) => identities.has(identity));
  const rows = await readQuarantineRows(ingestionDb, sourceId, selected, {
    maxVariants,
    quarantinedOnly: false,
  });
  const byIdentity = new Map(rows.map((row) => [row.sourceDocumentId, row]));
  const planDigest = sha256Hex(
    JSON.stringify([
      plan.version,
      plan.celex,
      plan.candidates.map(({ id, identity, rawDigest, rowFingerprint }) => [
        identity,
        id,
        rawDigest,
        rowFingerprint,
      ]),
    ]),
  );
  const counts = {
    attempted: 0,
    processed: 0,
    alreadyPromoted: 0,
    planChanged: 0,
  };
  // Each candidate is a separate language row. A changed row cannot authorize
  // a write to that row or invalidate the fingerprints of the other rows.
  for (const candidate of plan.candidates) {
    signal.throwIfAborted();
    if (!(await options.healthy())) {
      return { type: "held", reason: "load", ...counts } as const;
    }
    counts.attempted++;
    const { identity } = candidate;
    const language = identities.get(identity);
    const outcome =
      language === undefined
        ? planChanged("identity-outside-scope")
        : await applyCandidate({
            options,
            candidate,
            variant: { celex, language },
            row: byIdentity.get(identity),
            planDigest,
          });
    await journal({ type: "quarantine-candidate", identity, outcome });
    switch (outcome.type) {
      case "promoted":
        counts.processed++;
        break;
      case "already-promoted":
        counts.alreadyPromoted++;
        break;
      case "plan-changed":
        counts.planChanged++;
        break;
      case "held":
        return { type: "held", reason: "load", ...counts } as const;
      case "failed":
        return {
          type: "failed",
          step: "process-decision",
          identity,
          reason: outcome.reason,
          ...counts,
        } as const;
    }
  }
  return {
    type:
      counts.planChanged > 0 ? "quarantine-incomplete" : "quarantine-complete",
    ...counts,
  } as const;
};

export const runQuarantineReplay = async (options: QuarantineOptions) => {
  const { celex, signal } = options;
  signal.throwIfAborted();
  const identities = new Map(
    ECJ_LANGUAGES.flatMap((language) => {
      const identity = ecjSourceDocumentId(celex, language.toLowerCase());
      return identity === undefined ? [] : [[identity, language] as const];
    }),
  );
  return options.mode === "plan"
    ? await planQuarantine(options, [...identities.keys()])
    : await applyQuarantine(options, identities);
};
