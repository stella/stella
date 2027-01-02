import { panic, Result } from "better-result";

import { sanitizeErrorForOutput } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { CASE_LAW_ERASURE_REASONS } from "@/api/db/schema";
import type { CaseLawErasureReason } from "@/api/db/schema";
import { redactCaseLawDecisionWithSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-erasure";
// oxlint-disable-next-line no-restricted-imports -- CLI boundary: brands the decision id parsed from argv
import { toSafeId } from "@/api/lib/branded-types";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";
import {
  REMOVAL_LANE_WAIT_MS,
  removalLaneRefusal,
} from "@/api/lib/case-law/removal-lane-wait";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";

/**
 * GDPR redaction / takedown for a single case-law decision: strips
 * personal text from corpus index, the pg-fts index, object storage, and the
 * Postgres columns. The decision row (citation-graph node) is kept. The
 * reason is recorded with the erasure; only `import_rollback` leaves a row
 * that may later be removed.
 *
 *   bun run src/scripts/redact-case-law-decision.ts <decisionId> <reason>
 */
const USAGE = `Usage: bun run src/scripts/redact-case-law-decision.ts <decisionId> <${CASE_LAW_ERASURE_REASONS.join("|")}>`;

const isErasureReason = (value: string): value is CaseLawErasureReason =>
  CASE_LAW_ERASURE_REASONS.some((reason) => reason === value);

const safeErrorMessage = (error: unknown): string => {
  const safeError = sanitizeErrorForOutput(error);
  return safeError instanceof Error ? safeError.message : String(safeError);
};

export const formatRedactionCliReport = (
  decisionIdArg: string,
  redaction: Awaited<
    ReturnType<typeof redactCaseLawDecisionWithSupplementHolders>
  >,
): { exitCode: 0 | 1; message: string } => {
  /**
   * The decisions that also held the erased text, as supplements composed
   * into them: rebuilt without it, withheld under the erasure's hold until
   * its retry or a rerun rebuilds them, or withheld and counted as ones that
   * cannot be rebuilt from what is stored.
   */
  const holderReport = (): { exitCode: 0 | 1; lines: string[] } => {
    if (Result.isError(redaction)) {
      return { exitCode: 0, lines: [] };
    }
    const lines = redaction.value.holders.map((holder) => {
      switch (holder.type) {
        case "recomposed":
          return `Rebuilt decision ${holder.judgmentId} without the erased supplement.`;
        case "withheld":
          return `Withheld decision ${holder.judgmentId} until it is rebuilt without the erased supplement (${holder.reason}); the erasure's retry or a rerun rebuilds it.`;
        case "cannot-rebuild":
          return `Withheld decision ${holder.judgmentId}: it cannot be rebuilt from what is stored (${holder.reason}); it stays withdrawn and is counted in the source's ingestion health.`;
        default: {
          holder satisfies never;
          return panic(`Unhandled holder outcome: ${String(holder)}`);
        }
      }
    });
    return {
      exitCode: 0,
      lines,
    };
  };

  const report = ((): { exitCode: 0 | 1; message: string } => {
    if (Result.isError(redaction)) {
      // The fence failed, so nothing was written and nothing was erased.
      return {
        exitCode: 1,
        message: `Decision ${decisionIdArg} was not redacted; run it again: ${safeErrorMessage(redaction.error)}`,
      };
    }
    const outcome = redaction.value.redaction;
    switch (outcome.type) {
      case "redacted": {
        if (outcome.legacyRaw === "pending") {
          const corpus =
            outcome.erasure === "tombstoned"
              ? `Redacted decision ${decisionIdArg} across corpus stores; its payloads were members of a shared pack, so their addresses are tombstoned and served to nobody until the pack is rewritten.`
              : `Redacted decision ${decisionIdArg} across corpus stores and its own raw prefix.`;
          return {
            exitCode: 1,
            message: `${corpus} Erasure is pending: its source still holds raw objects of the earlier source-wide layout, which may include this decision's copy, and the raw sweep entry stays open until those copies are removed. Run \`case-law-raw-layout sweep-legacy --source <id>\` without \`--apply\` to list them; removing a single older copy is handled case by case with owner approval.`,
          };
        }
        const corpus =
          outcome.erasure === "tombstoned"
            ? `Redacted decision ${decisionIdArg} across all stores; its payloads were members of a shared pack, so their addresses are tombstoned and served to nobody until the pack is rewritten.`
            : `Redacted decision ${decisionIdArg} across all stores.`;
        return {
          exitCode: 0,
          message: corpus,
        };
      }
      case "superseded":
        return {
          exitCode: 1,
          message: `Decision ${decisionIdArg} observation superseded; no redaction applied.`,
        };
      case "not-found":
        return { exitCode: 1, message: `Decision ${decisionIdArg} not found.` };
      case "corpus-objects-remain": {
        const cause = safeErrorMessage(outcome.error);
        return {
          exitCode: 1,
          message: `Redacted decision ${decisionIdArg}, but corpus objects remain; pointer columns are kept for a retry: ${cause}`,
        };
      }
      default: {
        outcome satisfies never;
        return panic(`Unhandled redaction outcome: ${String(outcome)}`);
      }
    }
  })();

  const holders = holderReport();
  const exitCode = report.exitCode === 0 ? holders.exitCode : report.exitCode;
  return {
    exitCode,
    message: [report.message, ...holders.lines].join("\n"),
  };
};

if (import.meta.main) {
  registerSharedPublisherGate();

  // Hold the maintenance lane before the first statement: operator passes over
  // the case-law tables serialize here instead of deadlocking on row locks.
  await runScriptWithErrorOutput(async () => {
    const decisionIdArg = process.argv[2];
    const reasonArg = process.argv[3] ?? "";
    if (
      decisionIdArg === undefined ||
      decisionIdArg.length === 0 ||
      !isErasureReason(reasonArg)
    ) {
      console.error(USAGE);
      process.exit(1);
    }

    const lane = await enterCaseLawMaintenanceLane({
      mode: "whole-run",
      laneWaitMs: REMOVAL_LANE_WAIT_MS,
    });
    if (lane.status === "busy") {
      console.error(
        removalLaneRefusal({ decisionId: decisionIdArg, holder: lane.holder }),
      );
      process.exit(1);
    }
    const { ingestionDb } = lane.session;

    await refreshS3();
    await refreshCorpusS3();

    const redaction = await redactCaseLawDecisionWithSupplementHolders({
      decisionId: toSafeId<"caseLawDecision">(decisionIdArg),
      reason: reasonArg,
      scopedDb: ingestionDb,
    });

    const { exitCode, message } = formatRedactionCliReport(
      decisionIdArg,
      redaction,
    );
    if (exitCode === 0) {
      console.log(message);
    } else {
      console.error(message);
    }
    process.exit(exitCode);
  });
}
