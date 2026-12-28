import type { Node as PMNode } from "@tiptap/pm/model";
import { panic } from "better-result";

import type { ListedTerm } from "@stll/anonymize-chat/listed-terms";
import type { FolioAnonymizationTerm } from "@stll/folio-react";

import { useInspectorAnonymizationStore } from "@/components/inspector/inspector-anonymization-store";
import type { AnonymizationDetectionStatus } from "@/components/inspector/inspector-store-types";
import { getAnalytics } from "@/lib/analytics/provider";

import {
  buildAnonymizationDetectionKey,
  decideAnonymizationDetectionRun,
  dedupeDetectedAnonymizationTerms,
  shouldCommitAnonymizationDetectionResult,
} from "./docx-edit-mode.logic";

type StartAnonymizationDetectionOptions = {
  detect: (input: {
    text: string;
    workspaceId: string;
    excludedCanonicals: readonly string[];
    listedTerms: readonly ListedTerm[];
  }) => Promise<
    Record<"listed" | "pairs", readonly { original: string; label: string }[]>
  >;
  fieldId: string;
  onDetected: (terms: FolioAnonymizationTerm[]) => void;
  /** Read on every run so allowlist changes apply without a restart. */
  readExcludedCanonicals: () => readonly string[];
  /** Read on every run, like the exclusions. */
  readListedTerms: () => readonly ListedTerm[];
  /** The live editor view; only its current document is read. */
  view: { readonly state: { readonly doc: PMNode } };
  workspaceId: string;
};

type AnonymizationDetection = {
  /**
   * Reports that the document may have changed. A new document schedules
   * one detection run after edits settle; the same document is a no-op.
   */
  noteDocChanged: () => void;
  /** Runs detection now, e.g. after the allowlist changed. */
  run: () => void;
  stop: () => void;
};

/**
 * Fail-closed gate for every exit that relies on the live DOCX detection
 * (today: the anonymized download in the inspector facet). Returns true only
 * when each live detection for the field holds a result computed for exactly
 * the current document text and allowlist. Otherwise it starts detection for
 * the current version (the facet leaves its ready state) and returns false,
 * so the caller refuses; this does not depend on Folio reporting the edit.
 *
 * A field without a live DOCX detection passes: those exits detect the exact
 * text they send (the export detects the printed PDF it builds).
 */
export const confirmAnonymizationDetectionCurrent = (
  fieldId: string,
): boolean => {
  const confirms =
    useInspectorAnonymizationStore.getState().anonymizationDetectionsByFieldId[
      fieldId
    ];
  if (confirms === undefined) {
    return true;
  }
  let current = true;
  for (const confirm of confirms) {
    // Every detection is asked, so each stale one starts its own run.
    current = confirm.confirm() && current;
  }
  return current;
};

/** Each editor owns its status; success never hides another editor's failure. */
const publishDetectionStatus = (fieldId: string) => {
  const state = useInspectorAnonymizationStore.getState();
  const registrations = state.anonymizationDetectionsByFieldId[fieldId];
  if (registrations === undefined || registrations.length === 0) {
    return;
  }
  let running = false;
  for (const registration of registrations) {
    const status = registration.readStatus();
    switch (status) {
      case "error":
        state.markAnonymizationPipelineFailed(fieldId);
        return;
      case "idle":
      case "running":
        running = true;
        break;
      case "ready":
        break;
      default:
        status satisfies never;
        panic("Unhandled anonymization detection status");
    }
  }
  if (running) {
    state.markAnonymizationPipelineStarted(fieldId);
    return;
  }
  state.markAnonymizationPipelineRan(fieldId);
};

/**
 * Quiet period after the last edit before the whole document is detected
 * again, so a burst of keystrokes costs one worker run.
 */
const DETECTION_SETTLE_MS = 300;

/**
 * Runs the wasm anonymization pipeline against the live doc text and reports
 * each detected entity as a Folio decoration term. Work is event-driven: one
 * run at start, one per settled edit (`noteDocChanged`) or allowlist change
 * (`run`), and nothing while the document stays unchanged.
 *
 * Every run covers the whole document because detection uses cross-paragraph
 * context (coreference), and a result is only shown when it was computed for
 * the current text and allowlist.
 */
export const startAnonymizationDetection = ({
  detect,
  fieldId,
  onDetected,
  readExcludedCanonicals,
  readListedTerms,
  view,
  workspaceId,
}: StartAnonymizationDetectionOptions): AnonymizationDetection => {
  let cancelled = false;
  let failedKey: string | null = null;
  let status: AnonymizationDetectionStatus = "running";
  // Track the text+exclusions we received *results* for (not
  // just dispatched).
  //
  // Exclusions are part of the cache key: when the user marks
  // a detected entity as a false positive, the doc text is
  // unchanged but the worker needs to rerun with the new
  // allowlist so the now-excluded canonical disappears from
  // detected terms without waiting for the user to edit.
  let lastDeliveredKey: string | null = null;
  // The worker client owns the deadline. Keep one request pending until
  // it settles so slow scans never accumulate duplicate document jobs.
  let requestStatus: "idle" | "running" = "idle";
  // ProseMirror documents are immutable, so the same node always has the
  // same text: serialize each document once, however often it is checked.
  let lastRead: { doc: PMNode; text: string } | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSettleTimer = () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };
  const setStatus = (next: AnonymizationDetectionStatus) => {
    if (status !== next) {
      status = next;
      publishDetectionStatus(fieldId);
    }
  };
  const readText = (): string => {
    const { doc } = view.state;
    if (lastRead?.doc === doc) {
      return lastRead.text;
    }
    const text = doc.textBetween(0, doc.content.size, "\n", "\n");
    lastRead = { doc, text };
    return text;
  };
  const readDetectionInput = () => {
    const text = readText();
    const excludedCanonicals = readExcludedCanonicals();
    const listedTerms = readListedTerms();
    return {
      text,
      excludedCanonicals,
      listedTerms,
      cacheKey: buildAnonymizationDetectionKey({
        text,
        excludedCanonicals,
        listedTerms,
      }),
    };
  };
  // The download gate and scheduled scans must resolve the same current
  // input. Undo can revisit either a delivered result or a failed scan.
  const confirmCurrent = (): boolean => {
    if (cancelled) {
      return false;
    }
    // This run reads the latest document, so a pending settle run is
    // redundant. While a request is in flight, its completion re-reads the
    // document and reruns when the text moved on.
    clearSettleTimer();
    // Cheap in-flight short-circuit before serializing the doc. The
    // decision helper repeats this guard for its own correctness, but the
    // read has to stay behind it.
    if (requestStatus === "running") {
      return false;
    }
    const { text, excludedCanonicals, listedTerms, cacheKey } =
      readDetectionInput();
    if (cacheKey === failedKey) {
      setStatus("error");
      return false;
    }
    const decision = decideAnonymizationDetectionRun({
      text,
      cacheKey,
      lastDeliveredKey,
      requestStatus,
    });
    switch (decision.action) {
      case "skip":
        return false;
      case "markRan":
      case "alreadyDelivered":
        setStatus("ready");
        return true;
      case "run":
        break;
      default:
        decision satisfies never;
        return panic("Unhandled anonymization detection decision");
    }
    requestStatus = "running";
    setStatus("running");
    detect({
      text,
      workspaceId,
      excludedCanonicals,
      listedTerms,
    })
      .then((result) => {
        requestStatus = "idle";
        if (cancelled) {
          return;
        }
        if (
          !shouldCommitAnonymizationDetectionResult({
            currentKey: readDetectionInput().cacheKey,
            requestKey: cacheKey,
          })
        ) {
          run();
          return;
        }
        lastDeliveredKey = cacheKey;
        failedKey = null;
        onDetected(
          dedupeDetectedAnonymizationTerms([...result.listed, ...result.pairs]),
        );
        setStatus("ready");
        return;
      })
      .catch((error: unknown) => {
        requestStatus = "idle";
        if (cancelled) {
          return;
        }
        if (
          !shouldCommitAnonymizationDetectionResult({
            currentKey: readDetectionInput().cacheKey,
            requestKey: cacheKey,
          })
        ) {
          getAnalytics().captureError(error, {
            fingerprintKey: "startAnonymizationDetection.run:failure",
            scope: {
              type: "handler",
              handlerId: "startAnonymizationDetection.run:failure",
            },
          });
          run();
          return;
        }
        failedKey = cacheKey;
        getAnalytics().captureError(error, {
          fingerprintKey: "startAnonymizationDetection.run:failure-2",
          scope: {
            type: "handler",
            handlerId: "startAnonymizationDetection.run:failure-2",
          },
        });
        setStatus("error");
      });
    return false;
  };
  const run = () => {
    confirmCurrent();
  };
  const scheduleRun = () => {
    clearSettleTimer();
    settleTimer = setTimeout(run, DETECTION_SETTLE_MS);
  };
  useInspectorAnonymizationStore
    .getState()
    .registerAnonymizationDetection(fieldId, {
      confirm: confirmCurrent,
      readStatus: () => status,
      retry: () => {
        failedKey = null;
        run();
      },
    });
  publishDetectionStatus(fieldId);
  // The doc text isn't always populated when the view first captures (lazy
  // DOCX load, async paged rendering); the load itself is a document change
  // and reaches `noteDocChanged`.
  scheduleRun();
  return {
    noteDocChanged: () => {
      if (cancelled || view.state.doc === lastRead?.doc) {
        return;
      }
      scheduleRun();
    },
    run,
    stop: () => {
      cancelled = true;
      clearSettleTimer();
      useInspectorAnonymizationStore
        .getState()
        .unregisterAnonymizationDetection(fieldId, confirmCurrent);
      publishDetectionStatus(fieldId);
    },
  };
};
