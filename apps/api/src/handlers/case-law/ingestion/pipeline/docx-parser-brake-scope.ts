import { panic, Result } from "better-result";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { parseDocx } from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { contextStore } from "@/api/lib/async-context/context-stores";
import type { SafeId } from "@/api/lib/branded-types";
import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  parseScannedDocxReadOnly,
  type ReadOnlyParsedDocx,
} from "@/api/lib/file-scan/document-parsers";
import { DocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import { DOCX_PARSER_BRAKE_VERSION } from "@/api/lib/file-scan/docx-parser-host";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK,
  PARSER_BRAKE_REASON,
  type TerminalParserBrakeReason,
} from "@/api/lib/legal-search/parser-brake-constants";
import {
  beginReconciliationParserBrakeAttempt,
  finishReconciliationParserBrakeAttempt,
  type ParserBrakeState,
} from "@/api/lib/legal-search/reconciliation-store";
import { WorkRefusal } from "@/api/lib/load/work-admission";

/** Court adapters whose document reader parses DOCX files through the brake. */
export const DOCX_BRAKE_ADAPTER_KEYS: ReadonlySet<string> = new Set([
  ADAPTER_KEYS.HU_BHGY,
  ADAPTER_KEYS.CZ_UOHS,
]);

export type DocxBrakeTickBudget = {
  used: number;
  readonly max: number;
  /** Set when a real `WorkRefusal(busy)` occurs so the batch stops downloading further items in this tick. */
  busy: boolean;
};

export const createDocxBrakeTickBudget = (
  max: number = DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK,
): DocxBrakeTickBudget => ({ used: 0, max, busy: false });

export type ReconciliationDocxBrakeScope = {
  readonly db: ScopedDb;
  readonly sourceId: SafeId<"caseLawSource">;
  readonly leaseToken: SafeId<"caseLawSourceIngestionLease">;
  readonly identityKey: string;
  readonly now: () => Date;
  readonly parserVersion?: string | undefined;
  readonly tickBudget: DocxBrakeTickBudget;
  /** Set once this decision has started at least one DOCX parse, so a multi-file decision (>25 files) can finish once started. */
  itemStarted?: boolean | undefined;
  lastBrakeFailure?: ParserBrakeState | undefined;
};

const brakeScopeStore = contextStore<ReconciliationDocxBrakeScope>(
  "case-law.reconciliation-docx-brake-scope",
);

export const withReconciliationDocxBrakeScope = <T>(
  scope: ReconciliationDocxBrakeScope,
  operation: () => T,
): T => brakeScopeStore.run(scope, operation);

/**
 * True for errors raised by the DOCX subprocess brake itself (limit hit,
 * worker busy/aborted, or worker crash). Court adapters must let these escape
 * instead of silently storing a listing-only or parse-failed decision.
 */
export const isCourtDocxBrakeError = (
  error: unknown,
): error is DocumentParserLimitError | SubprocessError | WorkRefusal =>
  DocumentParserLimitError.is(error) ||
  (WorkRefusal.is(error) && error.pool === "docx-light") ||
  SubprocessError.is(error);

export const classifyCourtDocxBrakeError = (
  error: unknown,
):
  | { readonly kind: "failed"; readonly reason: TerminalParserBrakeReason }
  | { readonly kind: "rollback" } => {
  if (WorkRefusal.is(error) && error.pool === "docx-light") {
    return { kind: "rollback" };
  }
  if (DocumentParserLimitError.is(error)) {
    switch (error.reason) {
      case "memory":
        return { kind: "failed", reason: PARSER_BRAKE_REASON.MEMORY };
      case "size":
        return { kind: "failed", reason: PARSER_BRAKE_REASON.SIZE };
      case "timeout":
        return { kind: "failed", reason: PARSER_BRAKE_REASON.TIMEOUT };
      default: {
        error.reason satisfies never;
        return panic(
          `Unhandled DocumentParserLimitError reason: ${String(error.reason)}`,
        );
      }
    }
  }
  if (SubprocessError.is(error)) {
    // Only a worker that started and died while reading this file counts as a
    // crash of the file. Spawn refusals, missing worker files, machine OOM
    // before start, and orderly cancellations roll back instead of holding
    // every court DOCX.
    if (
      error.workerStarted === true &&
      error.termination?.reason !== "cancelled"
    ) {
      return { kind: "failed", reason: PARSER_BRAKE_REASON.CRASH };
    }
    return { kind: "rollback" };
  }
  return { kind: "rollback" };
};

/**
 * Parses a court DOCX through the bounded background subprocess worker with
 * `"court"` metric isolation. Inside a reconciliation scope, enforces the
 * per-tick cap and performs write-before-start (`started`) + finalize/rollback
 * persistence on `case_law_reconciliation_items`. Outside a reconciliation
 * scope (e.g. dry-run replay or unit tests), writes nothing to the database.
 */
export const parseCourtDocxWithBrake = async (
  file: ScannedFile,
  options: Parameters<typeof parseDocx>[1] | undefined,
  signal?: AbortSignal,
): Promise<ReadOnlyParsedDocx> => {
  const scope = brakeScopeStore.getStore();
  if (scope === undefined) {
    return await parseScannedDocxReadOnly(file, options, "background", {
      signal,
      caller: "court",
    });
  }

  if (!scope.itemStarted && scope.tickBudget.used >= scope.tickBudget.max) {
    return await Promise.reject(
      new WorkRefusal({
        message: "DOCX parser per-tick reconciliation budget reached",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      }),
    );
  }
  scope.itemStarted = true;
  scope.tickBudget.used += 1;

  const parserVersion = scope.parserVersion ?? DOCX_PARSER_BRAKE_VERSION;
  const sha256 = sha256Hex(new Uint8Array(file.bytes));

  const began = await beginReconciliationParserBrakeAttempt(scope.db, {
    sourceId: scope.sourceId,
    leaseToken: scope.leaseToken,
    identityKey: scope.identityKey,
    parserVersion,
    sha256,
    now: scope.now(),
  });

  const parsed = await Result.tryPromise({
    try: async () =>
      await parseScannedDocxReadOnly(file, options, "background", {
        signal,
        caller: "court",
      }),
    catch: (cause) => cause,
  });

  if (Result.isOk(parsed)) {
    if (began.outcome === "recorded") {
      await finishReconciliationParserBrakeAttempt(scope.db, {
        sourceId: scope.sourceId,
        leaseToken: scope.leaseToken,
        identityKey: scope.identityKey,
        parserVersion,
        sha256,
        outcome: { type: "succeeded" },
        previous: began.previous,
      });
    }
    return parsed.value;
  }

  const classified = classifyCourtDocxBrakeError(parsed.error);
  if (began.outcome === "recorded") {
    await finishReconciliationParserBrakeAttempt(scope.db, {
      sourceId: scope.sourceId,
      leaseToken: scope.leaseToken,
      identityKey: scope.identityKey,
      parserVersion,
      sha256,
      outcome:
        classified.kind === "failed"
          ? { type: "failed", reason: classified.reason }
          : { type: "rollback" },
      previous: began.previous,
    });
  } else if (began.outcome === "untracked" && classified.kind === "failed") {
    scope.lastBrakeFailure = {
      reason: classified.reason,
      attempts: 1,
      version: parserVersion,
      sha256,
    };
  }

  return await Promise.reject(
    parsed.error instanceof Error
      ? parsed.error
      : new Error(String(parsed.error)),
  );
};
