import { skipToken, useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { useInspectorAnonymizationStore } from "@/components/inspector/inspector-anonymization-store";
import {
  createPipelineRunRegistry,
  type PipelineRun,
} from "@/components/inspector/pipeline-run-registry.logic";
import { fetchPrintPdf } from "@/components/pdf/peek/peek-pdf-print";
import {
  detectFileAnonymizationTerms,
  type FilePreviewPolicy,
} from "@/lib/anonymize/file-anonymization-policy";
import { extractPdfAnonymizationText } from "@/lib/anonymize/pdf-anonymization-geometry";
import { ClientOperationError } from "@/lib/errors/client";
import { captureQueryError, readQueryResult } from "@/lib/errors/query-result";
import {
  allocateEntityOverlayId,
  clearAnonymizationForField,
  commitAnonymizationForField,
} from "@/lib/pdf/anonymization-cache";
import {
  buildPerPage,
  locateOverlayEntities,
} from "@/lib/pdf/anonymization-helpers";
import type {
  EntityOverlay,
  FileAnonymization,
} from "@/lib/pdf/anonymization-types";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { anonymizationAllowlistOptions } from "@/lib/workspaces/queries/anonymization-allowlist";
import { anonymizationTermsOptions } from "@/lib/workspaces/queries/anonymization-terms";

/** How a finished run ended: its terms were committed, or there was no text
 *  to look for them in. */
type AnonymizePdfOutcome = "complete" | "no-text";

const pipelineRuns = createPipelineRunRegistry();
const anonymizePdf = async ({
  workspaceId,
  fieldId,
  policy,
  signal,
}: {
  workspaceId: string;
  fieldId: string;
  policy: FilePreviewPolicy;
  signal: AbortSignal;
}) => {
  const run = pipelineRuns.start(fieldId);
  // Tell the inspector facet a producer is in flight so
  // it shows "Detecting entities…" while the wasm pipeline
  // runs. Mirrored on every terminal exit below.
  useInspectorAnonymizationStore
    .getState()
    .markAnonymizationPipelineStarted(fieldId);
  const result = await Result.tryPromise(
    async () =>
      await runPipelineAndCommit({
        workspaceId,
        fieldId,
        policy,
        signal,
        run,
      }),
  );
  if (!signal.aborted && pipelineRuns.canCommit(fieldId, run)) {
    const store = useInspectorAnonymizationStore.getState();
    if (Result.isError(result)) {
      store.markAnonymizationPipelineFailed(fieldId);
    } else {
      switch (result.value) {
        case "complete":
          store.markAnonymizationPipelineRan(fieldId);
          break;
        case "no-text":
          clearAnonymizationForField(fieldId);
          store.markAnonymizationPipelineNoText(fieldId);
          break;
        default:
          result.value satisfies never;
          panic(`Unhandled anonymization outcome: ${String(result.value)}`);
      }
    }
  }
  // Release ownership before propagating an error. A cancelled run cannot
  // overwrite a successor's status, and no failure can leave this field locked.
  pipelineRuns.finish(fieldId, run);
  return result;
};

export const useFileAnonymizationPipeline = ({
  enabled,
  fieldId,
  mimeType,
  workspaceId,
  entityId,
  runPipeline = anonymizePdf,
}: {
  enabled: boolean;
  fieldId: string;
  mimeType?: string | undefined;
  workspaceId: string;
  entityId: string | null;
  runPipeline?: typeof anonymizePdf;
}): void => {
  const retry = useInspectorAnonymizationStore(
    (state) => state.anonymizationRetryByFieldId[fieldId] ?? 0,
  );
  const pipelineStatus = useInspectorAnonymizationStore(
    (state) => state.anonymizationPipelineStatusByFieldId[fieldId] ?? "idle",
  );
  const normalizedMimeType = mimeType ?? null;
  const vocabularyQuery = useQuery({
    ...anonymizationTermsOptions(workspaceId),
    enabled,
  });
  const vocabularyQueryView = queryView(vocabularyQuery);
  useQueryViewError(vocabularyQueryView, "useFileAnonymizationPipeline:query");
  const allowlistQuery = useQuery({
    ...anonymizationAllowlistOptions({ workspaceId, entityId }),
    enabled,
  });
  const allowlistQueryView = queryView(allowlistQuery);
  useQueryViewError(allowlistQueryView, "useFileAnonymizationPipeline:query-2");
  const policy =
    vocabularyQuery.status === "success" && allowlistQuery.status === "success"
      ? { vocabulary: vocabularyQuery.data, allowlist: allowlistQuery.data }
      : null;
  useQuery({
    enabled: enabled && pipelineStatus !== "error" && policy !== null,
    queryFn:
      policy === null
        ? skipToken
        : async ({ signal }) => {
            const result = await runPipeline({
              workspaceId,
              fieldId,
              policy,
              signal,
            });
            if (signal.aborted) {
              return "cancelled";
            }
            if (Result.isError(result)) {
              captureQueryError(result.error, {
                fingerprintKey: "useFileAnonymizationPipeline.queryFn:failure",
                scope: {
                  type: "handler",
                  handlerId: "useFileAnonymizationPipeline.queryFn:failure",
                },
              });
            }
            return readQueryResult(result);
          },
    queryKey: [
      "file-anonymization",
      {
        fieldId,
        entityId,
        mimeType: normalizedMimeType,
        retry,
        workspaceId,
        policy,
      },
    ],
    // The cached outcome cannot restore the viewer's single overlay slot.
    // Re-entering a policy must scan again, even if it succeeded before.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retryOnMount: false,
    retry: false,
  });
};

const runPipelineAndCommit = async ({
  workspaceId,
  fieldId,
  policy,
  signal,
  run,
}: {
  workspaceId: string;
  fieldId: string;
  policy: FilePreviewPolicy;
  signal: AbortSignal;
  run: PipelineRun;
}): Promise<AnonymizePdfOutcome> => {
  const buffer = await fetchPrintPdf({ workspaceId, fieldId, signal });
  const extraction = await extractPdfAnonymizationText(buffer);
  if (!extraction.text.trim()) {
    return "no-text";
  }
  const terms = await detectFileAnonymizationTerms({
    purpose: "preview",
    text: extraction.text,
    workspaceId,
    policy,
  });
  const overlayEntities: EntityOverlay[] = [];
  const seenRanges = new Set<string>();
  for (const term of terms) {
    const located = locateOverlayEntities({
      extraction,
      term: term.text,
      label: term.label,
      allocateId: allocateEntityOverlayId,
      seenRanges,
    });
    if (located.isErr()) {
      // Fail closed, as the export does: an overlay that leaves part of a
      // term uncovered would read as anonymized while it is not.
      return await Promise.reject(
        new ClientOperationError({
          action: "anonymizePdf",
          message: "An anonymized term could not be positioned on the page",
          cause: located.error,
        }),
      );
    }
    overlayEntities.push(...located.value);
  }

  if (signal.aborted || !pipelineRuns.canCommit(fieldId, run)) {
    return "complete";
  }

  const perPage = buildPerPage(overlayEntities);

  const data: FileAnonymization = {
    entities: overlayEntities,
    perPage,
    extraction,
  };

  commitAnonymizationForField(fieldId, data);
  // Mirror the detection result into the inspector
  // matches store. The DOCX path publishes via Folio's
  // plugin on every transaction; the PDF path runs
  // once-per-document, so we publish here for the
  // count badge. The "started/ran" lifecycle bookkeeping
  // lives in the wrapping `anonymizePdf` so the facet
  // exits the "Detecting…" state on errors too.
  const countByCanonical = new Map<string, number>();
  const labelByCanonical = new Map<string, string>();
  let totalMatches = 0;
  for (const overlay of overlayEntities) {
    const canonical = overlay.text;
    countByCanonical.set(canonical, (countByCanonical.get(canonical) ?? 0) + 1);
    if (!labelByCanonical.has(canonical)) {
      labelByCanonical.set(canonical, overlay.label);
    }
    totalMatches += 1;
  }
  useInspectorAnonymizationStore
    .getState()
    .publishAnonymizationMatches(fieldId, {
      totalMatches,
      countByCanonical,
      labelByCanonical,
    });
  return "complete";
};

export const clearAnonymization = (fieldId: string): void => {
  pipelineRuns.cancel(fieldId);
  clearAnonymizationForField(fieldId);
  // Also drop the matches-store entry for this field so
  // the inspector facet stops showing a stale count when
  // the user navigates away mid-detection. Idempotent for
  // fields that were never published.
  useInspectorAnonymizationStore.getState().clearAnonymizationMatches(fieldId);
};
