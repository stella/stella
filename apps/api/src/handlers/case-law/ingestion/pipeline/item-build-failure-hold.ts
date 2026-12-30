import { panic, Result } from "better-result";
import * as v from "valibot";

import type {
  SourceSliceWalk,
  SyncPage,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  ITEM_BUILD_FAILURE_KIND,
  type ItemBuildFailure,
  WALK_WINDOW_REWALK,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeId } from "@/api/lib/branded-types";
import { EVIDENCE_RETRY_CLASS } from "@/api/lib/case-law/failure-evidence-retry-values";
import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "@/api/lib/errors/read-outcome";
import { logger } from "@/api/lib/observability/logger";

import { tipWindowSlices } from "../reconciliation-plan";
import {
  captureFailureEvidence,
  ingestionFailureRecordIdentity,
} from "./failure-evidence";
import type { IngestionFailureRow } from "./failure-evidence-persistence";

/**
 * How long one page may hold its cursor on items it could not build.
 *
 * A page whose items failed without a typed row holds the cursor, so the next
 * cycle builds them again. That is bounded per page: once the same cursor has
 * held for {@link UNAVAILABLE_CYCLES_BEFORE_MARKING} consecutive cycles in
 * which nothing else held it, each failed item is recorded in the failure
 * ledger with its kind and the cycles it held, and the page advances. One item
 * the adapter can never build therefore cannot stop the source. The ledger
 * row is the item's quarantine record: its kind, the publisher's reference
 * and the cycles its page held. An item whose read failed is no listed
 * item with an identity (that one is stored listing-only and retried), so its
 * failure names the reconciliation slices that list it again, and the page
 * marks them owed before it advances.
 *
 * The count is the page's, not each item's: it bounds the page however its
 * failing items change between cycles. It lives in the source row's `config`
 * under {@link ITEM_BUILD_FAILURE_HOLD_CONFIG_KEY}, beside the cursor it
 * holds, stays at the bound once reached, and is cleared when the page
 * settles.
 */
export const ITEM_BUILD_FAILURE_HOLD_CONFIG_KEY = "itemBuildFailureHold";

/** `sourceCursor` is the ingestion cursor of the page held, not a pagination
 *  cursor a caller sends. */
export type ItemBuildFailureHold = {
  sourceCursor: string | null;
  cycles: number;
};

const holdSchema = v.object({
  sourceCursor: v.nullable(v.string()),
  cycles: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

/**
 * The hold a run starts from. A malformed one is reported and counted again
 * from zero; the next write replaces it.
 */
export const loadItemBuildFailureHold = ({
  adapterKey,
  config,
}: {
  adapterKey: string;
  config: Record<string, unknown> | null;
}): ItemBuildFailureHold | null => {
  const stored = config?.[ITEM_BUILD_FAILURE_HOLD_CONFIG_KEY];
  if (stored === undefined) {
    return null;
  }
  const parsed = v.safeParse(holdSchema, stored);
  if (parsed.success) {
    return parsed.output;
  }
  logger.warn("case_law.ingestion.item_build_failure_hold_malformed", {
    adapterKey,
    issues: v.summarize(parsed.issues),
  });
  return null;
};

/**
 * The failures a page leaves without a row. A typed refusal is settled by the
 * rejected input it returns; one the page claims but did not return is not.
 */
export const unsettledItemBuildFailures = ({
  decisions,
  itemBuildFailures = [],
}: Pick<SyncPage, "itemBuildFailures"> & {
  decisions: readonly { plainTextOutcome: { type: string } }[];
}): ItemBuildFailure[] => {
  const typedRows = decisions.filter(
    ({ plainTextOutcome }) => plainTextOutcome.type === "item_build_failed",
  ).length;
  const omitted: ItemBuildFailure[] = [];
  const typedClaims: ItemBuildFailure[] = [];
  for (const failure of itemBuildFailures) {
    switch (failure.kind) {
      case ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED:
        typedClaims.push(failure);
        break;
      case ITEM_BUILD_FAILURE_KIND.IDENTITY_UNPROVED:
      case ITEM_BUILD_FAILURE_KIND.READ_FAILED:
      case ITEM_BUILD_FAILURE_KIND.LISTING_INVALID:
      case ITEM_BUILD_FAILURE_KIND.UNKEYABLE:
      case ITEM_BUILD_FAILURE_KIND.BUILD_FAILED:
        omitted.push(failure);
        break;
      default:
        failure satisfies never;
        return panic(`Unhandled item build failure: ${String(failure)}`);
    }
  }
  return [...omitted, ...typedClaims.slice(typedRows)];
};

export type ItemBuildFailurePlan =
  | { type: "settled" }
  | { type: "hold"; hold: ItemBuildFailureHold }
  | {
      type: "advance";
      cycles: number;
      failures: readonly ItemBuildFailure[];
    };

/**
 * What a page's unsettled failures cost it this cycle, given the hold the
 * previous cycles left. Pure, so the bound is testable on its own: a hold on
 * another cursor is a different page and starts again from one.
 */
export const planItemBuildFailureHold = ({
  unsettled,
  prior,
  cursor,
}: {
  unsettled: readonly ItemBuildFailure[];
  prior: ItemBuildFailureHold | null;
  cursor: string | null;
}): ItemBuildFailurePlan => {
  if (unsettled.length === 0) {
    return { type: "settled" };
  }
  // Capped: a page that passed its items and is held again on the same
  // cursor stays at the bound instead of counting on forever.
  const cycles = Math.min(
    (prior?.sourceCursor === cursor ? prior.cycles : 0) + 1,
    UNAVAILABLE_CYCLES_BEFORE_MARKING,
  );
  return cycles < UNAVAILABLE_CYCLES_BEFORE_MARKING
    ? { type: "hold", hold: { sourceCursor: cursor, cycles } }
    : { type: "advance", cycles, failures: unsettled };
};

/** More slices than any adapter's bounds span: a year of days, with room. */
const MAX_REWALK_SLICES = 400;

/**
 * The slices to mark owed for the unread items a page passes, each once: an
 * item's own slices in walk order, and for an item that names none, the
 * source's next walk window as of `now`. Their walk lists the items again,
 * and only a walk that reads a slice whole clears its mark.
 */
export const rewalkSlicesOf = (
  failures: readonly ItemBuildFailure[],
  walk: Pick<
    SourceSliceWalk,
    "nextSlice" | "previousSlice" | "sliceOf" | "tipWindowDays"
  >,
  now: Date,
): string[] => {
  const slices = new Set<string>();
  for (const failure of failures) {
    if (!("rewalk" in failure)) {
      continue;
    }
    if (failure.rewalk === WALK_WINDOW_REWALK) {
      for (const slice of tipWindowSlices(walk, now).toReversed()) {
        slices.add(slice);
      }
      continue;
    }
    const { fromSlice, toSlice } = failure.rewalk;
    let spanned = 0;
    for (
      let slice: string | null = fromSlice;
      slice !== null;
      slice = slice === toSlice ? null : walk.nextSlice(slice)
    ) {
      spanned += 1;
      if (spanned > MAX_REWALK_SLICES) {
        return panic(
          `Re-walk bounds ${fromSlice}..${toSlice} span more than ${String(MAX_REWALK_SLICES)} slices`,
        );
      }
      slices.add(slice);
    }
  }
  return [...slices];
};

/** BCP 47 "undetermined": the listing item was never read far enough to say. */
const UNDETERMINED_LANGUAGE = "und";

const ITEM_BUILD_FAILURE_ERROR_PREFIX = "item_build_failed";

const failureDetail = (failure: ItemBuildFailure): string => {
  switch (failure.kind) {
    case ITEM_BUILD_FAILURE_KIND.IDENTITY_UNPROVED:
      return failure.reason;
    case ITEM_BUILD_FAILURE_KIND.READ_FAILED: {
      const answer =
        failure.httpStatus === null
          ? "no publisher answer"
          : `publisher status ${failure.httpStatus}`;
      return failure.rewalk === WALK_WINDOW_REWALK
        ? `${answer}; no slice named, the next walk window owed a re-walk`
        : `${answer}; slices ${failure.rewalk.fromSlice}..${failure.rewalk.toSlice} owed a re-walk`;
    }
    case ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED:
    case ITEM_BUILD_FAILURE_KIND.LISTING_INVALID:
    case ITEM_BUILD_FAILURE_KIND.UNKEYABLE:
    case ITEM_BUILD_FAILURE_KIND.BUILD_FAILED:
      return failure.kind;
    default:
      failure satisfies never;
      return panic(`Unhandled item build failure: ${String(failure)}`);
  }
};

type AdvancedItemRowsOptions = {
  sourceId: SafeId<"caseLawSource">;
  adapterKey: string;
  cursor: string | null;
  cycles: number;
  failures: readonly ItemBuildFailure[];
  observation: { order: bigint; observedAt: Date };
};

/**
 * One ledger row per item the page advances past: its kind, the publisher's
 * reference, and how many consecutive cycles its page held the cursor. The
 * same item advanced again keeps its one row; an item without a reference is
 * told apart by its page and position.
 *
 * The evidence is permanent, as for every rejected listing record: replay
 * reruns the captured record and cannot read the publisher again.
 */
export const advancedItemFailureRows = ({
  sourceId,
  adapterKey,
  cursor,
  cycles,
  failures,
  observation,
}: AdvancedItemRowsOptions): IngestionFailureRow[] =>
  failures.map((failure, index) => {
    const recordKey =
      failure.reference ?? `${cursor ?? "start"}#${String(index)}`;
    const record = {
      type: "rejected" as const,
      recordKey,
      recordHash: sha256Hex(JSON.stringify([adapterKey, recordKey])),
      language: UNDETERMINED_LANGUAGE,
      reason: `${ITEM_BUILD_FAILURE_ERROR_PREFIX}:${failure.kind}`,
      message: `${failureDetail(failure)}; its page held the cursor ${String(cycles)} consecutive cycles, then passed it`,
      recordIdentity: `item-build-failure:${sha256Hex(JSON.stringify([adapterKey, failure.kind, recordKey]))}`,
    };
    const captured = captureFailureEvidence({ record, observation });
    return {
      evidenceRetryClass: EVIDENCE_RETRY_CLASS.PERMANENT,
      sourceId,
      caseNumber: recordKey,
      language: null,
      errorType: record.reason,
      errorMessage: record.message,
      cursor,
      ...ingestionFailureRecordIdentity({
        sourceDocumentId: undefined,
        recordIdentity: record.recordIdentity,
        replayEvidence: Result.isOk(captured) ? captured.value : undefined,
      }),
      ...(Result.isOk(captured) ? { replayEvidence: captured.value } : {}),
    };
  });
