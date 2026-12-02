import { Result } from "better-result";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import * as v from "valibot";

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
import { decisionRecoveryRowFingerprint } from "@/api/handlers/case-law/ingestion/pipeline/recovery-fence";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import type { DecisionRecoveryFence } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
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
  fence: DecisionRecoveryFence,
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
      return await runTipDecisionStep(
        signal,
        async () =>
          await recover(
            {
              input,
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
              fence,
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
  maxVariants: number,
) =>
  await ingestionDb((tx) =>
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
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          inArray(caseLawDecisions.sourceDocumentId, identities),
          isNull(caseLawDecisions.redactedAt),
          like(caseLawDecisions.caseNumber, "plaintext-quarantine:%"),
          storedObservationIsListingOnly(caseLawDecisions.metadata),
        ),
      )
      .orderBy(caseLawDecisions.sourceDocumentId)
      .limit(maxVariants),
  );

type QuarantineRow = Awaited<ReturnType<typeof readQuarantineRows>>[number];

const changedPlanIdentities = (
  candidates: QuarantinePlan["candidates"],
  rows: QuarantineRow[],
) =>
  candidates.flatMap((candidate) =>
    rows.some(
      (row) =>
        row.id === candidate.id &&
        row.sourceDocumentId === candidate.identity &&
        row.rowFingerprint === candidate.rowFingerprint &&
        isPlainTextQuarantineSourceDocumentId(row.caseNumber),
    )
      ? []
      : [candidate.identity],
  );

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

export const runQuarantineReplay = async (options: QuarantineOptions) => {
  const { celex, ingestionDb, sourceId, maxVariants, signal, healthy } =
    options;
  signal.throwIfAborted();
  const identities = new Map(
    ECJ_LANGUAGES.flatMap((language) => {
      const identity = ecjSourceDocumentId(celex, language.toLowerCase());
      return identity === undefined ? [] : [[identity, language] as const];
    }),
  );
  const reviewed =
    options.mode === "apply"
      ? new Map(
          options.plan.candidates.map((candidate) => [
            candidate.identity,
            candidate,
          ]),
        )
      : undefined;
  if (reviewed !== undefined && reviewed.size > maxVariants) {
    return { type: "quarantine-plan-over-cap" } as const;
  }
  const selectedIdentities =
    reviewed === undefined
      ? [...identities.keys()]
      : [...reviewed.keys()].filter((identity) => identities.has(identity));
  const rows = await readQuarantineRows(
    ingestionDb,
    sourceId,
    selectedIdentities,
    maxVariants,
  );

  if (options.mode === "apply") {
    const changed = changedPlanIdentities(options.plan.candidates, rows);
    if (changed.length > 0) {
      return {
        type: "quarantine-plan-changed",
        identities: changed,
      } as const;
    }
  }

  const candidates: QuarantinePlan["candidates"] = [];
  const failures: { identity: string; reason: string }[] = [];
  let attempted = 0;
  let processed = 0;
  for (const row of rows) {
    const identity = row.sourceDocumentId;
    const language = identity === null ? undefined : identities.get(identity);
    if (
      identity === null ||
      language === undefined ||
      !isPlainTextQuarantineSourceDocumentId(row.caseNumber)
    ) {
      continue;
    }
    signal.throwIfAborted();
    if (!(await healthy())) {
      return { type: "held", reason: "load", attempted, processed } as const;
    }
    attempted++;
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
    if (raw.isErr() || raw.value === null) {
      failures.push({
        identity,
        reason: raw.isErr() ? "raw-read-failed" : "raw-missing",
      });
      continue;
    }
    const rawDigest = sha256Hex(raw.value);
    if (
      reviewed !== undefined &&
      reviewed.get(identity)?.rawDigest !== rawDigest
    ) {
      failures.push({ identity, reason: "stored-payload-changed" });
      continue;
    }

    const decision = parseRetainedQuarantine(row, identity, raw.value);
    if (decision.isErr()) {
      failures.push({ identity, reason: decision.error });
      continue;
    }
    if (options.mode === "plan") {
      candidates.push({
        id: row.id,
        identity,
        rawDigest,
        rowFingerprint: row.rowFingerprint,
      });
      continue;
    }

    if (!(await healthy())) {
      return { type: "held", reason: "load", attempted, processed } as const;
    }
    const outcome = await attemptQuarantineWrite(
      options,
      { celex, language },
      { ...decision.value, sourceRawBytes: raw.value },
      {
        decisionId: row.id,
        sourceDocumentId: identity,
        sourceHash: row.sourceHash,
        sourceHashVersion: row.sourceHashVersion,
        sourceRawS3Key: row.sourceRawS3Key,
        sourceObservationOrder: row.sourceObservationOrder,
        rowFingerprint: row.rowFingerprint,
        quarantineCaseNumber: row.caseNumber,
      },
    );
    if (outcome.type !== "processed") {
      return {
        type: "failed",
        step: "process-decision",
        identity,
        reason:
          outcome.type === "pipeline-failed" ? outcome.reason : outcome.type,
        attempted,
        processed,
      } as const;
    }
    signal.throwIfAborted();
    processed++;
  }
  return options.mode === "plan"
    ? ({
        type: "quarantine-planned",
        plan: { version: 1, celex, candidates },
        attempted,
        failures,
      } as const)
    : ({
        type:
          failures.length > 0 ? "quarantine-incomplete" : "quarantine-complete",
        attempted,
        processed,
        failures,
      } as const);
};
