import { useMemo, useRef } from "react";

import type { EditorView } from "@tiptap/pm/view";

import type { ListedTerm } from "@stll/anonymize-chat/listed-terms";
import type { FolioAnonymizationTerm } from "@stll/folio-react";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";

import { normalizeAnonymizationSelection } from "@/components/inspector/anonymization-selection";
import {
  useInspectorAnonymizationStore,
  useIsAnonymizationActive,
} from "@/components/inspector/inspector-anonymization-store";
import { anonymizeChatTextInWorker } from "@/lib/anonymize/anonymize-chat-worker-client";
import { listedFileTerms } from "@/lib/anonymize/file-anonymization-policy.logic";
import { useDocumentMaskPolicy } from "@/lib/anonymize/use-document-mask-policy";

import { startAnonymizationDetection } from "./docx-anonymization-detection";
import {
  aggregateAnonymizationMatches,
  buildExcludedCanonicalsSet,
  mergeAnonymizationTerms,
} from "./docx-edit-mode.logic";

const NO_EXCLUSIONS: ReadonlySet<string> = new Set<string>();
const NO_DETECTED_TERMS: FolioAnonymizationTerm[] = [];

type UseDocxAnonymizationHighlightsOptions = {
  editorView: EditorView | null;
  entityId: string;
  fieldId: string;
  workspaceId: string;
};

/**
 * The workspace anonymization terms and the detected entities, as the
 * `anonymizationTerms` Folio highlights, and the handler that publishes
 * their occurrences to the inspector facet.
 */
export const useDocxAnonymizationHighlights = ({
  editorView,
  entityId,
  fieldId,
  workspaceId,
}: UseDocxAnonymizationHighlightsOptions) => {
  // True while the inspector's Anonymization facet is mounted.
  // We gate both the term feed *and* entity detection on
  // this so highlights paint only while the user is on that tab
  // — switching to Metadata / History / Suggestions clears the
  // overlay immediately and stops the wasm pipeline from running
  // in the background.
  const isAnonymizationActive = useIsAnonymizationActive();
  const { policy, policyError: policyReadFailed } = useDocumentMaskPolicy({
    workspaceId,
    fieldId,
    entityId,
    enabled: isAnonymizationActive,
  });
  const policyReady = policy !== null;
  const workspaceTermEntries = policy?.vocabulary.entries;
  const organizationMatches = policy?.organization.matches;
  // Detected-entity highlights — runs the wasm anonymization
  // pipeline against the live doc text and exposes each detected
  // entity as a Folio decoration term. Combined with workspace
  // vocabulary so the editor shows everything that *would* be
  // anonymized right now, not only the curated catalogue.
  //
  // Re-runs when the doc text changes (settled inside the
  // pipeline) so edits and reloads pick up new entities without
  // re-running on every keystroke, and does nothing while the
  // document stays unchanged.
  // Exposed by the detection effect below so the exclusions-watching
  // effect can kick a fresh run the moment the allowlist changes, and
  // the match callback can report document changes.
  const detectionRef = useRef<ReturnType<
    typeof startAnonymizationDetection
  > | null>(null);
  // Hold the latest exclusions in a ref so detection sees fresh
  // exclusions without re-installing itself on every keystroke /
  // mutation.
  const excludedCanonicalsRef = useRef<readonly string[]>([]);
  const listedTermsRef = useRef<readonly ListedTerm[]>([]);
  useExternalSyncEffect(() => {
    if (isAnonymizationActive && policyReadFailed) {
      useInspectorAnonymizationStore
        .getState()
        .markAnonymizationPipelineFailed(fieldId);
    }
  }, [fieldId, isAnonymizationActive, policyReadFailed]);
  // Never detect against missing policy. Leaving the facet or losing its
  // policy clears previous detections until a complete read returns: the
  // detected terms belong to one detecting stretch and start over with it.
  const detecting = editorView !== null && isAnonymizationActive && policyReady;
  const [detectedAnonymizationTerms, setDetectedAnonymizationTerms] =
    useKeyedState<FolioAnonymizationTerm[]>(
      detecting ? fieldId : null,
      NO_DETECTED_TERMS,
    );
  useExternalSyncEffect(() => {
    const view = editorView;
    if (!view || !isAnonymizationActive || !policyReady) {
      return undefined;
    }
    const detection = startAnonymizationDetection({
      detect: anonymizeChatTextInWorker,
      fieldId,
      onDetected: setDetectedAnonymizationTerms,
      readExcludedCanonicals: () => excludedCanonicalsRef.current,
      readListedTerms: () => listedTermsRef.current,
      view,
      workspaceId,
    });
    // Expose the detection so an outside effect can kick a fresh
    // run right after the user toggles an exclusion, and the match
    // callback can report document edits.
    detectionRef.current = detection;
    return () => {
      detectionRef.current = null;
      detection.stop();
    };
  }, [
    editorView,
    isAnonymizationActive,
    policyReady,
    setDetectedAnonymizationTerms,
    workspaceId,
    fieldId,
  ]);
  // Per-doc allowlist: canonicals the user has flagged as false
  // positives. The chat-anon worker filters these out of its
  // detected entities itself; we still need to strip them from
  // the workspace catalog list, because catalog terms are sent
  // straight to Folio without going through the worker.
  const excludedCanonicalsSet =
    policy === null
      ? NO_EXCLUSIONS
      : buildExcludedCanonicalsSet(policy.allowlist.entries);
  useExternalSyncEffect(() => {
    excludedCanonicalsRef.current = [...excludedCanonicalsSet];
    listedTermsRef.current =
      workspaceTermEntries === undefined
        ? []
        : listedFileTerms(workspaceTermEntries, excludedCanonicalsSet);
    // Kick the detection right away so worker-found terms that
    // the user just added to the allowlist disappear, and a term just
    // listed is found in all its forms.
    detectionRef.current?.run();
  }, [excludedCanonicalsSet, workspaceTermEntries]);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const mergedAnonymizationTerms = useMemo<FolioAnonymizationTerm[]>(() => {
    if (
      !isAnonymizationActive ||
      !policyReady ||
      !workspaceTermEntries ||
      !organizationMatches
    ) {
      return NO_DETECTED_TERMS;
    }
    return [
      ...organizationMatches.map(({ surface, label }) => ({
        canonical: surface,
        label,
        variants: [],
      })),
      ...mergeAnonymizationTerms({
        isAnonymizationActive,
        workspaceTerms: workspaceTermEntries,
        detectedTerms: detectedAnonymizationTerms,
        excludedCanonicals: excludedCanonicalsSet,
      }),
    ];
  }, [
    policyReady,
    isAnonymizationActive,
    workspaceTermEntries,
    organizationMatches,
    detectedAnonymizationTerms,
    excludedCanonicalsSet,
  ]);
  // Publish Folio's match list to the inspector facet so it can
  // show counts and filter the workspace vocabulary list. Folio
  // reports it through `onAnonymizationMatchesChange` each time
  // the occurrences change. Skipped state updates are no-ops
  // (zustand suppresses sets that yield identical references);
  // the entry is cleared on unmount.
  const handleAnonymizationMatchesChange = (
    matches: readonly { canonical: string; label: string }[],
  ) => {
    const { publishAnonymizationMatches } =
      useInspectorAnonymizationStore.getState();
    if (!isAnonymizationActive) {
      return;
    }
    publishAnonymizationMatches(
      fieldId,
      aggregateAnonymizationMatches(matches),
    );
  };
  useExternalSyncEffect(() => {
    const { clearAnonymizationMatches } =
      useInspectorAnonymizationStore.getState();
    if (!isAnonymizationActive) {
      clearAnonymizationMatches(fieldId);
    }
    return () => {
      clearAnonymizationMatches(fieldId);
    };
  }, [fieldId, isAnonymizationActive]);

  return {
    /** Folio highlights these terms and reports their occurrences. */
    anonymizationTerms: mergedAnonymizationTerms,
    onAnonymizationMatchesChange: handleAnonymizationMatchesChange,
    /**
     * Call on every document change, the DOCX load included: entity
     * detection rereads the text once it settles, and ignores a document
     * it already read.
     */
    noteDocumentChanged: () => {
      detectionRef.current?.noteDocChanged();
    },
  };
};

/**
 * Two-way selection bridge between this document and the inspector
 * anonymization facet, returned as the matching `DocxEditor` props.
 */
export const useDocxAnonymizationSelection = (fieldId: string) => {
  // Bridge document selections → inspector "Name or word to look for"
  // input. Folio fires `onSelectionTextChange` with the range
  // and the resolved text on every selection-bearing
  // transaction, so we just have to length-gate and publish.
  // The cleanup clears the store so a second tab opening this
  // facet doesn't see a stale prefill from the previous file.
  const handleSelectionTextChange = (selection: {
    from: number;
    to: number;
    text: string;
  }) => {
    if (selection.from === selection.to) {
      return;
    }
    const single = normalizeAnonymizationSelection(selection.text);
    if (single === null) {
      return;
    }
    useInspectorAnonymizationStore
      .getState()
      .publishDocumentTextSelection(fieldId, single);
  };
  useExternalSyncEffect(
    () => () => {
      useInspectorAnonymizationStore
        .getState()
        .clearDocumentTextSelection(fieldId);
    },
    [fieldId],
  );

  // - Click in document → push to store as source="doc" with
  //   this editor's fieldId so only this document's facet
  //   reacts.
  // - Selection from sidebar (source="sidebar") → forward
  //   canonical + seq to Folio only when the bridged fieldId
  //   matches. Background editor panes (cached inactive tabs)
  //   stay quiet.
  // - Doc-sourced selections aren't echoed back to the editor —
  //   that would re-scroll on its own click.
  const handleAnonymizationTermClick = (canonical: string, label: string) => {
    useInspectorAnonymizationStore
      .getState()
      .selectAnonymizationTerm(canonical, label, "doc", fieldId);
  };
  const sidebarSelectedCanonical = useInspectorAnonymizationStore((s) =>
    s.anonymizationSelection.source === "sidebar" &&
    s.anonymizationSelection.fieldId === fieldId
      ? s.anonymizationSelection.canonical
      : null,
  );
  const sidebarSelectionSeq = useInspectorAnonymizationStore((s) =>
    s.anonymizationSelection.source === "sidebar" &&
    s.anonymizationSelection.fieldId === fieldId
      ? s.anonymizationSelection.seq
      : 0,
  );

  return {
    anonymizationSelectionSeq: sidebarSelectionSeq,
    onAnonymizationTermClick: handleAnonymizationTermClick,
    onSelectionTextChange: handleSelectionTextChange,
    selectedAnonymizationCanonical: sidebarSelectedCanonical,
  };
};
