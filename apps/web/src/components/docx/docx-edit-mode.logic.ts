import type { ListedTerm } from "@stll/anonymize-chat/listed-terms";
import { normalizeForExclusion } from "@stll/anonymize-chat/normalization";
import type { FolioAnonymizationTerm } from "@stll/folio-react";

import { activeFileVocabulary } from "@/lib/anonymize/file-anonymization-policy.logic";
import type { FileAnonymizationVocabulary } from "@/lib/anonymize/file-anonymization-policy.logic";
import { detached } from "@/lib/detached";

export type AutosaveStatus =
  | "synced"
  | "pending"
  | "syncing"
  | "failed"
  /** Not saved: the organization's plan has no room for the draft. */
  | "storageFull"
  /** The document lacks the text; the server keeps it as a copy. */
  | "kept";

type ResolveCheckpointAutosaveStatusOptions = {
  buffer: ArrayBuffer | null;
  checkpointSaved: boolean;
};

/**
 * Shared decision for the three near-duplicate checkpoint paths
 * (debounced autosave, awaitable flush, and the Cmd/Ctrl+S
 * handler). All three serialize the live editor, then persist the
 * resulting buffer: a missing buffer or a failed round-trip leaves
 * the session "failed"; a successful round-trip is "synced".
 *
 * The `null` buffer case mirrors `ref.save()` returning nothing
 * (nothing to persist), so callers pass `null` rather than
 * branching on it themselves.
 */
export const resolveCheckpointAutosaveStatus = ({
  buffer,
  checkpointSaved,
}: ResolveCheckpointAutosaveStatusOptions): AutosaveStatus => {
  if (buffer === null) {
    return "failed";
  }

  return checkpointSaved ? "synced" : "failed";
};

type TrailingSingleFlightOptions = {
  run: () => Promise<void>;
  onError?: (error: unknown) => void;
};

/**
 * Single-flight coordinator with a coalesced trailing run.
 *
 * The three checkpoint paths (debounced autosave, awaitable flush,
 * and the Cmd/Ctrl+S handler) each snapshot the live editor and
 * persist the result. Firing two concurrently races two `save()`
 * round-trips whose `setAutosaveStatus` writes land in
 * nondeterministic order, so a stale "pending"/"synced" can win.
 *
 * The returned `trigger` runs `run` immediately when idle. Triggers
 * that arrive while a run is in flight coalesce into exactly one
 * trailing run that fires after the in-flight run settles, no matter
 * how many arrived. Because `run` re-snapshots the editor when it
 * executes, the trailing run captures state produced during the
 * in-flight save (latest wins) and nothing is dropped.
 *
 * `trigger` resolves once a run that started at or after the call
 * has settled, so awaitable callers (flush before navigation) block
 * on a save that reflects their snapshot. A trigger during an
 * in-flight run is satisfied by the trailing run, never by the
 * already-snapshotted in-flight run.
 *
 * Rejections are routed to `onError` and never abort the trailing
 * run, leave a caller's promise unsettled, or surface as an
 * unhandled rejection; `onError` fires exactly once per failed run.
 */
export const createTrailingSingleFlight = ({
  run,
  onError,
}: TrailingSingleFlightOptions): (() => Promise<void>) => {
  let active = false;
  let queued = false;
  // Resolvers waiting for the *next* run to settle. A trigger is
  // satisfied only by a run that starts at or after it, since an
  // in-flight run may have snapshotted before the trigger fired.
  let nextRunSettlers: (() => void)[] = [];

  const drain = async () => {
    active = true;
    try {
      do {
        queued = false;
        const settlers = nextRunSettlers;
        nextRunSettlers = [];
        try {
          await run();
        } catch (error) {
          try {
            onError?.(error);
          } catch {
            // A reporter failure must not prevent settler resolution or
            // abort a queued trailing run below: onError is telemetry,
            // not part of the save contract.
          }
        }
        for (const settle of settlers) {
          settle();
        }
        // The returned trigger below can set `queued = true` while `run()`
        // above is in flight; the checker only sees the straight-line reset
        // on the line above and misses that concurrent path.
        // oxlint-disable-next-line typescript/no-unnecessary-condition
      } while (queued);
    } finally {
      active = false;
    }
  };

  // Returns the already-created `settled` promise synchronously (either
  // immediately, or after firing `drain` without awaiting it); wrapping in
  // `async` would add a redundant microtask and could let a trigger observe
  // a settled promise before `drain` has synchronously registered it as
  // active.
  // oxlint-disable-next-line typescript/promise-function-async
  return () => {
    const settled = new Promise<void>((resolve) => {
      // Runs synchronously: the resolver is registered before the
      // active/idle branch below reads or mutates coordinator state.
      nextRunSettlers.push(resolve);
    });
    if (active) {
      queued = true;
      return settled;
    }
    detached(drain(), "docx-edit-mode-logic.drain");
    return settled;
  };
};

type BuildAnonymizationDetectionKeyOptions = {
  text: string;
  excludedCanonicals: Iterable<string>;
  listedTerms: readonly ListedTerm[];
};

/**
 * Cache key for entity detection. Exclusions and
 * listed terms are part of the key because changing either must rerun
 * detection against the same text. Accepts
 * any iterable (set or already-deduped array) and sorts it so the
 * key is stable regardless of order.
 */
export const buildAnonymizationDetectionKey = ({
  text,
  excludedCanonicals,
  listedTerms,
}: BuildAnonymizationDetectionKeyOptions): string =>
  // Encode only the lists so punctuation cannot change its boundaries,
  // without escaping a potentially large document on every check.
  `${JSON.stringify([[...excludedCanonicals].toSorted(), listedTerms])}${text}`;

type DecideAnonymizationDetectionRunOptions = {
  text: string;
  cacheKey: string;
  lastDeliveredKey: string | null;
  requestStatus: "idle" | "running";
};

export type AnonymizationDetectionDecision =
  | { action: "skip" }
  | { action: "markRan" }
  | { action: "alreadyDelivered" }
  | { action: "run" };

/**
 * Decides what entity detection should do for the current
 * doc text and allowlist:
 * - `skip`: a request is still in flight, do nothing.
 * - `markRan`: empty doc, release the placeholder without running.
 * - `alreadyDelivered`: results for this exact key already landed.
 * - `run`: dispatch a fresh worker request.
 */
export const decideAnonymizationDetectionRun = ({
  text,
  cacheKey,
  lastDeliveredKey,
  requestStatus,
}: DecideAnonymizationDetectionRunOptions): AnonymizationDetectionDecision => {
  if (requestStatus === "running") {
    return { action: "skip" };
  }

  if (text.length === 0) {
    return { action: "markRan" };
  }

  if (cacheKey === lastDeliveredKey) {
    return { action: "alreadyDelivered" };
  }

  return { action: "run" };
};

export const shouldCommitAnonymizationDetectionResult = ({
  currentKey,
  requestKey,
}: {
  currentKey: string;
  requestKey: string;
}): boolean => currentKey === requestKey;

type DetectionPair = {
  original: string;
  label: string;
};

/**
 * Collapses worker-detected pairs into a deduplicated term list.
 * Two pairs collide when they share a label and a
 * case-insensitive original surface form; the first occurrence
 * wins and keeps its original casing.
 */
export const dedupeDetectedAnonymizationTerms = (
  pairs: readonly DetectionPair[],
): FolioAnonymizationTerm[] => {
  const byCanonical = new Map<string, FolioAnonymizationTerm>();
  for (const pair of pairs) {
    const key = `${pair.label} ${pair.original.toLowerCase()}`;
    if (!byCanonical.has(key)) {
      byCanonical.set(key, {
        canonical: pair.original,
        label: pair.label,
      });
    }
  }
  return [...byCanonical.values()];
};

type AllowlistEntry = {
  canonical: string;
};

/**
 * Per-doc allowlist of canonicals flagged as false positives,
 * lowercased so membership checks are case-insensitive against
 * both worker output and catalog terms.
 */
export const buildExcludedCanonicalsSet = (
  entries: readonly AllowlistEntry[],
): Set<string> => {
  const set = new Set<string>();
  for (const entry of entries) {
    set.add(normalizeForExclusion(entry.canonical));
  }
  return set;
};

type MergeAnonymizationTermsOptions = {
  isAnonymizationActive: boolean;
  workspaceTerms: FileAnonymizationVocabulary;
  detectedTerms: readonly FolioAnonymizationTerm[];
  excludedCanonicals: ReadonlySet<string>;
};

export const mergeAnonymizationTerms = ({
  isAnonymizationActive,
  workspaceTerms,
  detectedTerms,
  excludedCanonicals,
}: MergeAnonymizationTermsOptions): FolioAnonymizationTerm[] => {
  if (!isAnonymizationActive) {
    return [];
  }

  // The previous worker result can still be visible during a rescan.
  return [
    ...activeFileVocabulary(workspaceTerms, excludedCanonicals),
    ...detectedTerms.filter(
      ({ canonical }) =>
        !excludedCanonicals.has(normalizeForExclusion(canonical)),
    ),
  ];
};

type AnonymizationMatch = {
  canonical: string;
  label: string;
};

export type AggregatedAnonymizationMatches = {
  totalMatches: number;
  countByCanonical: Map<string, number>;
  labelByCanonical: Map<string, string>;
};

/**
 * Folds the plugin's live match list into the per-canonical counts
 * and labels the inspector facet publishes. The first label seen
 * for a canonical wins.
 */
export const aggregateAnonymizationMatches = (
  matches: readonly AnonymizationMatch[],
): AggregatedAnonymizationMatches => {
  const countByCanonical = new Map<string, number>();
  const labelByCanonical = new Map<string, string>();
  for (const match of matches) {
    countByCanonical.set(
      match.canonical,
      (countByCanonical.get(match.canonical) ?? 0) + 1,
    );
    if (!labelByCanonical.has(match.canonical)) {
      labelByCanonical.set(match.canonical, match.label);
    }
  }
  return {
    totalMatches: matches.length,
    countByCanonical,
    labelByCanonical,
  };
};
