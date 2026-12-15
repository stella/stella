import { lazy, Suspense, useRef, useState } from "react";
/**
 * Inspector facet — workspace-scoped anonymization vocabulary.
 *
 * Lists every term the workspace has marked as PII (joined with
 * the firm's org-wide catalog, server-side). Lets the user add a
 * new term inline and delete an existing one. Terms added here
 * are immediately consulted by the chat anonymizer, the PDF
 * inspector, and any other surface that loads the workspace
 * gazetteer.
 *
 * Downloads scan the saved file and apply the vocabulary and exclusions.
 */
import { useFormStatus } from "react-dom";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import {
  useExternalSyncEffect,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import {
  ChevronDownIcon as ChevronDown,
  ChevronRightIcon as ChevronRight,
  DownloadIcon as Download,
  ExternalLinkIcon,
  HideIcon,
  RotateCcwIcon as RotateCcw,
  Trash2Icon as Trash2,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { MenuItem, MenuPopup } from "@stll/ui/menu";
import { SplitButton } from "@stll/ui/split-button";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { confirmAnonymizationDetectionCurrent } from "@/components/docx/docx-anonymization-detection";
import { AnonymizationContextMenu } from "@/components/inspector/anonymization-context-menu";
import { AnonymizationMatchStatus } from "@/components/inspector/anonymization-match-status";
import {
  useAnonymizationMatches,
  useAnonymizationPipelineStatus,
  useInspectorAnonymizationStore,
} from "@/components/inspector/inspector-anonymization-store";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import { env } from "@/env";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { minimumVersions } from "@/lib/browser-support/browser-update";
import { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import {
  AnonymizedExportNoTextError,
  UnsupportedAnonymizedExportError,
} from "@/lib/pdf/anonymized-export-errors";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { anonymizationAllowlistOptions } from "@/lib/workspaces/queries/anonymization-allowlist";
import { anonymizationTermsOptions } from "@/lib/workspaces/queries/anonymization-terms";

const ManualRedactionSection = lazy(async () => {
  const m =
    await import("@/components/pdf/manual-redaction/manual-redaction-section");
  return { default: m.ManualRedactionSection };
});

/** The areas marked over the reader's pages, behind the area-marking switch. */
const readManualRedaction = async (fieldId: string) => {
  if (!env.VITE_FEATURE_PDF_AREA_REDACTION) {
    return null;
  }
  const { readManualRedactionExport } =
    await import("@/components/pdf/manual-redaction/manual-redaction-store");
  return readManualRedactionExport(fieldId);
};

// Org-wide ignore lands behind a dedicated org-settings handler
// with `organizationSettings` permissions; until that ships, the
// workspace endpoint accepts doc and workspace scopes only so a
// workspace editor cannot mask data firm-wide.
type AllowlistScope = "document" | "workspace";

/**
 * Labels users can pick from when tagging a new term. Mirrors
 * the chat anonymizer's default entity labels (`misc` is now
 * supported end-to-end in `@stll/anonymize-wasm`).
 */
const EMPTY_ANONYMIZATION_ENTRIES = Object.freeze([]);

const LABEL_OPTIONS = [
  "misc",
  "organization",
  "person",
  "address",
  "country",
  "phone number",
  "email address",
  "date",
  "date of birth",
  "bank account number",
  "iban",
  "tax identification number",
  "identity card number",
  "registration number",
  "case number",
  "credit card number",
  "passport number",
  "monetary amount",
  "land parcel",
] as const;

type LabelOption = (typeof LABEL_OPTIONS)[number];

// Misc is the safest default — most user-added terms don't
// fit the structured categories cleanly, and it forces the
// person to consciously upgrade the label when one of the
// PII-specific buckets really does apply.
const DEFAULT_LABEL: LabelOption = "misc";

// Map the anonymizer's English label strings (the pipeline
// emits canonicals like "organization", "phone number") onto
// the existing `common.anonymizationLabels.*` translation keys.
// Detector output not in this map falls back to the raw label
// string so unfamiliar categories still render something
// readable.
const LABEL_TRANSLATION_KEYS = {
  organization: "common.anonymizationLabels.organization",
  person: "common.anonymizationLabels.person",
  address: "common.anonymizationLabels.address",
  country: "common.country",
  "phone number": "common.anonymizationLabels.phoneNumber",
  "email address": "common.anonymizationLabels.emailAddress",
  date: "common.anonymizationLabels.date",
  "date of birth": "common.anonymizationLabels.dateOfBirth",
  "bank account number": "common.anonymizationLabels.bankAccountNumber",
  iban: "common.anonymizationLabels.iban",
  "tax identification number":
    "common.anonymizationLabels.taxIdentificationNumber",
  "identity card number": "common.anonymizationLabels.identityCardNumber",
  "registration number": "common.anonymizationLabels.registrationNumber",
  "case number": "caseLaw.columns.caseNumber",
  "credit card number": "common.anonymizationLabels.creditCardNumber",
  "passport number": "common.anonymizationLabels.passportNumber",
  "monetary amount": "common.anonymizationLabels.monetaryAmount",
  "land parcel": "common.anonymizationLabels.landParcel",
  misc: "common.anonymizationLabels.miscellaneous",
  // Back-compat alias: legacy server entries still labelled
  // "other" before the wasm runtime adopted the canonical
  // "misc" key. Kept so old workspace catalogs render with a
  // proper translated label instead of falling back to the
  // raw string.
  other: "common.anonymizationLabels.miscellaneous",
} as const satisfies Record<string, TranslationKey>;

type LabelTranslationKey = keyof typeof LABEL_TRANSLATION_KEYS;

const isLabelTranslationKey = (label: string): label is LabelTranslationKey =>
  Object.hasOwn(LABEL_TRANSLATION_KEYS, label);

type AnonymizationFacetProps = {
  workspaceId: string;
  /**
   * The currently-open document's field id. Used to look up the
   * live match snapshot the editor publishes so the facet can
   * show "N terms highlighted" and restrict the workspace list
   * to entries that actually appear in *this* document. Pass
   * `null` when the facet is mounted without an open editor
   * (peek mode, file list); the facet will then prompt the user
   * to open the full view and skip the per-doc filtering.
   */
  activeFieldId: string | null;
  /**
   * Entity id for the currently-open document. Used as the key
   * for the doc-scoped allowlist query so the override list
   * follows the file across version cuts. May be null when the
   * facet is mounted without an open document; in that case
   * doc-scoped reads are skipped and only workspace/org-wide
   * entries are visible.
   */
  entityId: string | null;
  /**
   * True when this facet's tab is the currently visible inspector
   * tab. Inactive document tabs stay mounted (just hidden), so
   * without this gate every parked Anonymization facet would
   * keep the global active counter bumped and the worker
   * detection running even after the user switched away.
   * Sidepeek leaves this defaulted (always visible).
   */
  isVisible?: boolean;
  /**
   * Invoked when the user clicks the "open full view" hint shown
   * while `activeFieldId` is null. Lets the side-peek caller wire
   * the same handler the ribbon's Full view button uses, so the
   * hint becomes the primary call-to-action instead of an
   * untriggerable label.
   */
  onOpenFullView?: () => void;
};

/**
 * Which detected groups are open, and the reveal of a document click: on every
 * doc-sourced selection bump for this document, the selection's group opens
 * and its row scrolls into view with a brief outline flash.
 */
const useDetectedGroupExpansion = (
  activeFieldId: string | null,
  detectedGroups: readonly (readonly [string, unknown])[],
) => {
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleGroup = (label: string) =>
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(label)) {
        next.delete(label);
      } else {
        next.add(label);
      }
      return next;
    });

  // Click in the document → highlight matching row here.
  // Subscribe to the bridge store and, on every doc-sourced
  // selection bump *for this document*, find the row by data
  // attribute, scroll it into view, and run a brief outline
  // flash. Sidebar-sourced selections (our own emits) are
  // ignored to avoid loops; selections from other docs (cached
  // tab panes) are ignored too.
  const containerRef = useRef<HTMLDivElement>(null);
  // Select primitives separately rather than returning a fresh
  // `{ canonical, label, seq }` object from the selector. Zustand
  // v5 uses referential equality on selector results, so an
  // object literal would re-render on every store change and risk
  // an infinite getSnapshot loop. Each primitive selector is
  // stable across unrelated updates.
  const docSelectionCanonical = useInspectorAnonymizationStore((s) =>
    s.anonymizationSelection.source === "doc" &&
    s.anonymizationSelection.fieldId === activeFieldId
      ? s.anonymizationSelection.canonical
      : null,
  );
  const docSelectionLabel = useInspectorAnonymizationStore((s) =>
    s.anonymizationSelection.source === "doc" &&
    s.anonymizationSelection.fieldId === activeFieldId
      ? s.anonymizationSelection.label
      : null,
  );
  const docSelectionSeq = useInspectorAnonymizationStore((s) =>
    s.anonymizationSelection.source === "doc" &&
    s.anonymizationSelection.fieldId === activeFieldId
      ? s.anonymizationSelection.seq
      : 0,
  );
  // Detected groups start collapsed; a doc click that lands on a detected
  // canonical opens its group in the render that sees the click (seeded 0,
  // the no-selection seq, so a selection waiting at mount counts too), and
  // the layout effect below scrolls to the row in the same commit.
  const [expandedForSeq, setExpandedForSeq] = useState(0);
  if (expandedForSeq !== docSelectionSeq) {
    setExpandedForSeq(docSelectionSeq);
    setExpandedGroups((prev) =>
      withDetectedGroupExpanded(prev, docSelectionLabel, detectedGroups),
    );
  }
  useLayoutSyncEffect(() => {
    if (!docSelectionCanonical) {
      return;
    }
    const root = containerRef.current;
    if (!root) {
      return;
    }
    // `seq` is part of the dep array so repeated clicks of the
    // same canonical re-fire the scroll + flash.
    const selector = `[data-anonymization-canonical="${CSS.escape(docSelectionCanonical)}"]`;
    const row = root.querySelector<HTMLElement>(selector);
    if (!row) {
      return;
    }
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    row.animate(
      [
        { boxShadow: "inset 0 0 0 2px var(--primary)" },
        { boxShadow: "inset 0 0 0 2px transparent" },
      ],
      { duration: 600, easing: "ease-out" },
    );
  }, [docSelectionCanonical, docSelectionSeq]);
  return { containerRef, expandedGroups, toggleGroup };
};

// The expanded set with the doc selection's group opened, or the same set when
// there is nothing to open. Only the detected section is collapsible —
// workspace term rows live above it and are always visible.
const withDetectedGroupExpanded = (
  expanded: ReadonlySet<string>,
  label: string | null,
  detectedGroups: readonly (readonly [string, unknown])[],
): ReadonlySet<string> => {
  if (
    label === null ||
    label.length === 0 ||
    expanded.has(label) ||
    !detectedGroups.some(([groupLabel]) => groupLabel === label)
  ) {
    return expanded;
  }
  const next = new Set(expanded);
  next.add(label);
  return next;
};

/**
 * The term field's draft. Folio selection bridge: picks up PM selections
 * that live in the off-screen hidden PM and aren't visible to
 * `window.getSelection()`. The docx editor wrapper wraps `view.dispatch` and
 * publishes the latest selected text on every selection-bearing transaction;
 * each published selection is a new object. The draft takes one in the render
 * that first sees it (on mount, on a field switch, or as it arrives) and keeps
 * it until the user types or a newer selection lands. A field without a
 * selection leaves the draft alone.
 */
const useTermDraft = (activeFieldId: string | null) => {
  const [draft, setDraft] = useState("");
  const folioSelection = useInspectorAnonymizationStore((s) =>
    activeFieldId === null
      ? undefined
      : s.documentTextSelectionByFieldId[activeFieldId],
  );
  const [takenSelection, setTakenSelection] =
    useState<typeof folioSelection>(undefined);
  const offeredSelection = folioSelection ?? takenSelection;
  if (offeredSelection !== takenSelection) {
    setTakenSelection(offeredSelection);
    if (offeredSelection !== undefined) {
      setDraft(offeredSelection.text);
    }
  }
  return [draft, setDraft] as const;
};

export const AnonymizationFacet = ({
  workspaceId,
  activeFieldId,
  entityId,
  isVisible = true,
  onOpenFullView,
}: AnonymizationFacetProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const analytics = useAnalytics();
  const formatLabel = (label: string): string =>
    isLabelTranslationKey(label) ? t(LABEL_TRANSLATION_KEYS[label]) : label;
  const termsQuery = useQuery(anonymizationTermsOptions(workspaceId));
  const termsQueryView = queryView(termsQuery);
  useQueryViewError(termsQueryView, "AnonymizationFacet:query");
  const createMutation = useIdempotentMutation({
    mutationFn: async (
      vars: {
        workspaceId: string;
        entries: readonly {
          canonical: string;
          label: string;
          variants?: readonly string[];
        }[];
      },
      request,
    ) => {
      const workspaceApi = api.workspaces({
        workspaceId: toSafeId<"workspace">(vars.workspaceId),
      });

      const response = await workspaceApi["anonymization-terms"].put(
        {
          entries: vars.entries.map((entry) =>
            entry.variants
              ? {
                  canonical: entry.canonical,
                  label: entry.label,
                  variants: [...entry.variants],
                }
              : {
                  canonical: entry.canonical,
                  label: entry.label,
                },
          ),
        },
        request,
      );

      // No `onError` capture here: the only caller awaits `mutateAsync` inside
      // a try/catch that captures and toasts, so a handler here would report
      // the same failure twice. `deleteMutation` below is fire-and-forget and
      // keeps its handler for that reason.
      return unwrapApiResponse(response);
    },
  });
  const deleteMutation = useMutation({
    mutationFn: async (vars: { workspaceId: string; entryId: string }) => {
      const workspaceApi = api.workspaces({
        workspaceId: toSafeId<"workspace">(vars.workspaceId),
      });

      const response = await workspaceApi["anonymization-terms"]({
        entryId: toSafeId<"anonymizationBlacklistEntry">(vars.entryId),
      }).delete({});

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AnonymizationFacet:failure",
        scope: { type: "handler", handlerId: "AnonymizationFacet:failure" },
      });
    },
  });

  const [pendingValue, setPendingValue] = useTermDraft(activeFieldId);
  const [pendingLabel, setPendingLabel] = useState<LabelOption>(DEFAULT_LABEL);

  // Tell the document editor to paint the in-document highlight
  // overlay while this facet is on screen; the overlay clears as
  // soon as the user switches to another inspector tab.
  //
  // Inspector tabs stay mounted (just hidden) when the user
  // switches between them, so gate on `isVisible` — without it,
  // every parked Anonymization facet kept the global active
  // counter bumped and the detection worker firing even after
  // the user moved on to a different document.
  useExternalSyncEffect(() => {
    if (!isVisible) {
      return undefined;
    }
    const { acquireAnonymizationActive, releaseAnonymizationActive } =
      useInspectorAnonymizationStore.getState();
    acquireAnonymizationActive();
    return releaseAnonymizationActive;
  }, [isVisible]);

  // Selection bridge — when the user highlights text inside the
  // file preview while this facet is mounted, prefill the "Add
  // term" input. Lets the workflow be "select in document → add"
  // without a floating popover. Works for both PDF text layer
  // and Folio/DOCX since both produce a standard window
  // Selection. Folio breaks lines for the paged renderer so
  // multi-line picks are normal even for short single-name
  // selections; collapse any whitespace run (incl. newlines)
  // into a single space rather than dropping the selection.
  //
  // Only fire when the selection's BOTH endpoints sit inside the
  // file preview surface (a `.layout-page` for Folio docs, the
  // PDF text layer, or the live file viewer). Without that
  // guard, any selection in the inspector pane (term names,
  // descriptions, anywhere in the sidebar) leaks into the input.
  // Skip selections that look
  // like they live inside an input/textarea so typing into the
  // term field itself doesn't keep overwriting the value.
  useMountEffect(() => {
    // PDF viewer renders a real DOM `.textLayer` whose
    // selections show up in `window.getSelection()`. The folio
    // paged editor doesn't — it sets PM selections
    // programmatically on an off-screen hidden PM and renders
    // visible selection via a custom overlay. Folio
    // selections come in via the inspector store
    // (read by `useTermDraft`); the listener here only
    // handles the PDF case.
    const PREVIEW_SURFACES = ".textLayer";
    const isInsidePreview = (node: Node | null): boolean => {
      const element =
        node instanceof Element ? node : (node?.parentElement ?? null);
      return element !== null && element.closest(PREVIEW_SURFACES) !== null;
    };
    const handler = () => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) {
        return;
      }
      if (
        !isInsidePreview(selection.anchorNode) ||
        !isInsidePreview(selection.focusNode)
      ) {
        return;
      }
      const raw = selection.toString();
      if (raw.length === 0) {
        return;
      }
      const single = raw.replace(/\s+/gu, " ").trim();
      if (single.length < 2 || single.length > 200) {
        return;
      }
      setPendingValue(single);
    };
    document.addEventListener("selectionchange", handler);
    return () => document.removeEventListener("selectionchange", handler);
  });

  const addTerm = async (canonical: string, label: LabelOption) => {
    const trimmed = canonical.trim();
    if (trimmed.length === 0) {
      return;
    }
    try {
      await createMutation.mutateAsync({
        workspaceId,
        entries: [{ canonical: trimmed, label }],
      });
      setPendingValue("");
      setPendingLabel(DEFAULT_LABEL);
      stellaToast.add({
        title: t("inspector.anonymization.termAddedToast", {
          value: trimmed,
        }),
        type: "success",
      });
    } catch (error) {
      analytics.captureError(error, {
        fingerprintKey: "AnonymizationFacet.addTerm:failure",
        scope: {
          type: "handler",
          handlerId: "AnonymizationFacet.addTerm:failure",
        },
      });
      notifyUserError(error, t("errors.actionFailed"));
    }
  };
  const submitTerm = async () => {
    await addTerm(pendingValue, pendingLabel);
  };

  const allEntries = termsQuery.data?.entries;
  const matchSnapshot = useAnonymizationMatches(activeFieldId);
  const pipelineStatus = useAnonymizationPipelineStatus(activeFieldId);
  const allowlistQuery = useQuery({
    ...anonymizationAllowlistOptions({ workspaceId, entityId }),
    enabled: activeFieldId !== null,
  });
  const allowlistQueryView = queryView(allowlistQuery);
  useQueryViewError(allowlistQueryView, "AnonymizationFacet:query-2");
  const allowlistEntries = allowlistQuery.data?.entries;
  const matchesReady =
    pipelineStatus === "ready" &&
    termsQuery.status === "success" &&
    allowlistQuery.status === "success";
  const createAllowlistMutation = useIdempotentMutation({
    mutationFn: async (
      vars: {
        workspaceId: string;
        entityId: string | null;
        canonical: string;
        label: string;
        scope: AllowlistScope;
      },
      request,
    ) => {
      const workspaceApi = api.workspaces({
        workspaceId: toSafeId<"workspace">(vars.workspaceId),
      });

      const response = await workspaceApi["anonymization-allowlist"].put(
        {
          canonical: vars.canonical,
          label: vars.label,
          scope: vars.scope,
          ...(vars.scope === "document" && vars.entityId
            ? { entityId: toSafeId<"entity">(vars.entityId) }
            : {}),
        },
        request,
      );
      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AnonymizationFacet:failure-2",
        scope: { type: "handler", handlerId: "AnonymizationFacet:failure-2" },
      });
    },
  });
  const deleteAllowlistMutation = useMutation({
    mutationFn: async (vars: { workspaceId: string; entryId: string }) => {
      const workspaceApi = api.workspaces({
        workspaceId: toSafeId<"workspace">(vars.workspaceId),
      });

      const response = await workspaceApi["anonymization-allowlist"]({
        entryId: toSafeId<"anonymizationAllowlistEntry">(vars.entryId),
      }).delete({});
      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AnonymizationFacet:failure-3",
        scope: { type: "handler", handlerId: "AnonymizationFacet:failure-3" },
      });
    },
  });
  // Restrict the visible workspace vocabulary to entries whose
  // canonical form is actually present in the open document. When
  // no document is open (peek mode, file list) `activeFieldId` is
  // null and the snapshot is empty — we fall back to the full
  // catalog so the user can still curate terms. Same fallback
  // while `!matchesReady`: detection hasn't published yet, so
  // filtering would collapse the list to "0 matches" and look
  // identical to "actually nothing matches".
  const catalogEntries = allEntries ?? EMPTY_ANONYMIZATION_ENTRIES;
  const activeAllowlistEntries =
    allowlistEntries ?? EMPTY_ANONYMIZATION_ENTRIES;
  const entries = (() => {
    if (activeFieldId && matchesReady) {
      return catalogEntries.filter((entry) =>
        matchSnapshot.countByCanonical.has(entry.canonical),
      );
    }
    return catalogEntries;
  })();
  const noOpenDocument = activeFieldId === null;
  const [downloadStatus, setDownloadStatus] = useState<"idle" | "running">(
    "idle",
  );
  const canDownloadAnonymized =
    activeFieldId !== null && matchesReady && downloadStatus === "idle";

  const downloadDisabledReason = (() => {
    if (downloadStatus === "running") {
      return t("common.preparing");
    }
    return pipelineStatus === "no-text"
      ? t("inspector.anonymization.noText")
      : t("inspector.anonymization.waitForMatches");
  })();

  const handleDownloadAnonymized = async () => {
    if (!activeFieldId || !canDownloadAnonymized) {
      return;
    }
    // Fail closed: when the open document changed since its last detection,
    // this starts detection for the current version and the facet leaves its
    // ready state; the user downloads once that run lands.
    if (!confirmAnonymizationDetectionCurrent(activeFieldId)) {
      return;
    }
    setDownloadStatus("running");
    const download = await Result.tryPromise(async () => {
      const [{ downloadAnonymizedFile }, manualRedaction] = await Promise.all([
        import("@/components/inspector/anonymized-file-download"),
        readManualRedaction(activeFieldId),
      ]);
      return await downloadAnonymizedFile({
        entityId,
        fieldId: activeFieldId,
        manualRedaction,
        queryClient,
        workspaceId,
      });
    }).then((result) => (result.isErr() ? result : result.value));
    setDownloadStatus("idle");
    // Anticipated answers, not failures: say what to do, report nothing.
    if (download.isErr() && AnonymizedExportNoTextError.is(download.error)) {
      notifyUserProblem("expected", t("inspector.anonymization.noText"));
      return;
    }
    if (download.isErr() && BrowserFeatureUnsupportedError.is(download.error)) {
      notifyUserProblem("expected", t("browserUpdate.pdfTitle"), {
        description: `${t("browserUpdate.minimums", minimumVersions("pdf"))} ${t("browserUpdate.otherBrowser")}`,
      });
      return;
    }
    if (download.isErr()) {
      analytics.captureError(download.error, {
        fingerprintKey: "AnonymizationFacet.handleDownloadAnonymized:failure",
        scope: {
          type: "handler",
          handlerId: "AnonymizationFacet.handleDownloadAnonymized:failure",
        },
      });
      notifyUserError(
        download.error,
        UnsupportedAnonymizedExportError.is(download.error)
          ? t("inspector.anonymization.unsupportedVisualContent")
          : userErrorFromThrown(download.error, t("errors.actionFailed")),
      );
    }
  };

  // Auto-detected entities to surface in the "Detected" section.
  // Skip canonicals that already live in the workspace catalog —
  // those render above under "Matching workspace terms" so the
  // user doesn't see the same name twice. Excluded canonicals
  // disappear from the live match snapshot (they're filtered out
  // before Folio sees them), so re-merge them from the
  // exclusions store with their remembered label.
  const workspaceCanonicals = new Set(
    catalogEntries.map((entry) => entry.canonical),
  );
  // Index allowlist entries by canonical (case-insensitive) so the
  // UI knows which detected rows are currently overridden, plus
  // which scope they sit at (for the restore button targeting).
  type AllowlistRow = NonNullable<typeof allowlistEntries>[number];
  const allowlistByCanonical = (() => {
    const map = new Map<string, AllowlistRow[]>();
    for (const entry of activeAllowlistEntries) {
      const key = entry.canonical.toLocaleLowerCase();
      const list = map.get(key);
      if (list) {
        list.push(entry);
      } else {
        map.set(key, [entry]);
      }
    }
    return map;
  })();
  const detectedGroups = (() => {
    type Row = {
      canonical: string;
      count: number;
      isExcluded: boolean;
    };
    const groups = new Map<string, Row[]>();
    const seen = new Set<string>();
    const push = (
      label: string,
      canonical: string,
      count: number,
      isExcluded: boolean,
    ) => {
      const key = canonical.toLocaleLowerCase();
      if (workspaceCanonicals.has(canonical) || seen.has(key)) {
        return;
      }
      seen.add(key);
      const row = { canonical, count, isExcluded };
      const list = groups.get(label);
      if (list) {
        list.push(row);
      } else {
        groups.set(label, [row]);
      }
    };
    for (const [canonical, count] of matchSnapshot.countByCanonical) {
      const label = matchSnapshot.labelByCanonical.get(canonical) ?? "other";
      const isExcluded = allowlistByCanonical.has(
        canonical.toLocaleLowerCase(),
      );
      push(label, canonical, count, isExcluded);
    }
    // Allowlist entries that no longer show up in the live match
    // snapshot (pipeline already dropped them) still need a row so
    // the user can restore them.
    for (const entry of activeAllowlistEntries) {
      push(entry.label, entry.canonical, 0, true);
    }
    const compareText = compareByLocale(locale);
    for (const list of groups.values()) {
      list.sort((a, b) => compareText(a.canonical, b.canonical));
    }
    return [...groups.entries()].toSorted(([a], [b]) => compareText(a, b));
  })();
  const { containerRef, expandedGroups, toggleGroup } =
    useDetectedGroupExpansion(activeFieldId, detectedGroups);

  const selectFromSidebar = (canonical: string, label: string) => {
    if (activeFieldId === null) {
      return;
    }
    useInspectorAnonymizationStore
      .getState()
      .selectAnonymizationTerm(canonical, label, "sidebar", activeFieldId);
  };

  return (
    <div
      ref={containerRef}
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
    >
      <QueryViewFeedback view={termsQueryView} />
      {activeFieldId !== null && (
        <QueryViewFeedback view={allowlistQueryView} />
      )}
      <h3 className="text-foreground text-sm font-medium">
        {t("inspector.anonymization.title")}
      </h3>
      {activeFieldId !== null && (
        <div className="flex flex-col gap-1.5">
          <Button
            aria-label={t("inspector.anonymization.downloadAction")}
            className="w-full justify-start"
            disabled={!canDownloadAnonymized}
            disabledReason={downloadDisabledReason}
            onClick={() => {
              detached(
                handleDownloadAnonymized(),
                "anonymization-facet.download",
              );
            }}
            size="sm"
            variant="outline"
          >
            <Download />
            {downloadStatus === "running"
              ? t("common.preparing")
              : t("inspector.anonymization.downloadAction")}
          </Button>
          <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
            {t("inspector.anonymization.downloadHint")}
          </p>
        </div>
      )}
      {env.VITE_FEATURE_PDF_AREA_REDACTION && activeFieldId !== null && (
        <Suspense fallback={null}>
          <ManualRedactionSection fieldId={activeFieldId} />
        </Suspense>
      )}
      {pipelineStatus === "error" && activeFieldId !== null && (
        <Button
          aria-label={t("common.retry")}
          className="w-full justify-start"
          onClick={() => {
            detached(
              Promise.all([
                termsQuery.refetch(),
                allowlistQuery.refetch(),
              ]).then(([terms, allowlist]) => {
                if (
                  terms.status !== "success" ||
                  allowlist.status !== "success"
                ) {
                  return undefined;
                }
                return useInspectorAnonymizationStore
                  .getState()
                  .retryAnonymizationPipeline(activeFieldId);
              }),
              "anonymization.retry-policy",
            );
          }}
          size="sm"
          variant="outline"
        >
          <RotateCcw />
          {t("common.retry")}
        </Button>
      )}

      <Form action={submitTerm}>
        <div className="flex flex-col gap-2 rounded-md border p-3">
          <Input
            autoComplete="off"
            disabled={createMutation.isPending}
            onChange={(event) => setPendingValue(event.target.value)}
            placeholder={t("inspector.anonymization.addPlaceholder")}
            value={pendingValue}
          />
          <div className="flex items-center gap-2">
            <Combobox<LabelOption>
              autoHighlight
              disabled={createMutation.isPending}
              filter={matchesComboboxItem}
              items={[...LABEL_OPTIONS]}
              itemToStringLabel={formatLabel}
              onValueChange={(next) => {
                if (next) {
                  setPendingLabel(next);
                }
              }}
              value={pendingLabel}
            >
              <ComboboxInput
                aria-label={t("inspector.anonymization.labelPickerAriaLabel")}
                className="h-9 min-w-0 flex-1 text-xs"
                placeholder={t(
                  "inspector.anonymization.labelPickerPlaceholder",
                )}
                triggerLabel={t("common.showOptions")}
              />
              <ComboboxPopup>
                <ComboboxList>
                  {(option: LabelOption) => (
                    <ComboboxItem key={option} value={option}>
                      {formatLabel(option)}
                    </ComboboxItem>
                  )}
                </ComboboxList>
                <ComboboxEmpty>
                  {t("inspector.anonymization.labelPickerEmpty")}
                </ComboboxEmpty>
              </ComboboxPopup>
            </Combobox>
            <AddTermSubmitButton
              disabled={pendingValue.trim().length === 0}
              label={t("common.add")}
            />
          </div>
        </div>
      </Form>

      {(() => {
        if (noOpenDocument) {
          return (() => {
            if (onOpenFullView) {
              return (
                <Button
                  layout="wrap"
                  className="text-muted-foreground hover:bg-muted/50 hover:text-foreground w-full gap-2.5 rounded-md px-3 py-2.5 text-sm leading-relaxed"
                  onClick={onOpenFullView}
                  type="button"
                  variant="ghost"
                >
                  <ExternalLinkIcon className="size-4 shrink-0" />
                  <span>{t("inspector.anonymization.openFullViewHint")}</span>
                </Button>
              );
            }
            return (
              <div className="text-muted-foreground flex items-start gap-2.5 rounded-md px-3 py-2.5 text-sm leading-relaxed">
                <ExternalLinkIcon className="mt-0.5 size-4 shrink-0" />
                <span>{t("inspector.anonymization.openFullViewHint")}</span>
              </div>
            );
          })();
        }
        return (
          <AnonymizationMatchStatus
            matchCount={matchSnapshot.totalMatches}
            pipelineStatus={pipelineStatus}
          />
        );
      })()}

      <div className="flex flex-col gap-1">
        <div className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
          {noOpenDocument || !matchesReady
            ? t("inspector.anonymization.workspaceTermsHeading", {
                count: String(entries.length),
              })
            : t("inspector.anonymization.matchedWorkspaceTermsHeading", {
                count: String(entries.length),
              })}
        </div>
        {termsQuery.isLoading && (
          <div className="text-muted-foreground py-6 text-center text-xs">
            {t("common.loading")}
          </div>
        )}
        {!termsQuery.isLoading && entries.length === 0 && (
          <div className="text-muted-foreground rounded-md border border-dashed py-6 text-center text-xs">
            {noOpenDocument || (allEntries?.length ?? 0) === 0
              ? t("inspector.anonymization.emptyState")
              : t("inspector.anonymization.noMatchesInDocument")}
          </div>
        )}
        {entries.map((entry) => {
          const hitCount = matchSnapshot.countByCanonical.get(entry.canonical);
          return (
            <div
              className="hover:bg-muted/50 flex items-center justify-between gap-2 rounded-md border px-3 py-2"
              data-anonymization-canonical={entry.canonical}
              key={entry.id}
            >
              <Button
                className="flex min-w-0 flex-1 flex-col"
                onClick={() => selectFromSidebar(entry.canonical, entry.label)}
                variant="plain"
              >
                <TruncatedText className="text-sm font-medium">
                  {entry.canonical}
                </TruncatedText>
                <span className="text-muted-foreground text-xs">
                  {formatLabel(entry.label)}
                </span>
              </Button>
              <div className="flex items-center gap-1">
                {hitCount !== undefined && hitCount > 0 && (
                  <Tooltip
                    content={t(
                      "inspector.anonymization.termMatchCountAriaLabel",
                      {
                        count: hitCount,
                      },
                    )}
                    render={
                      <span
                        className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs tabular-nums"
                        aria-label={t(
                          "inspector.anonymization.termMatchCountAriaLabel",
                          {
                            count: hitCount,
                          },
                        )}
                        role="group"
                      />
                    }
                  >
                    {format.number(hitCount)}
                  </Tooltip>
                )}
                <Button
                  disabled={deleteMutation.isPending}
                  disabledReason={t("common.deleting")}
                  onClick={(event) => {
                    event.stopPropagation();
                    deleteMutation.mutate({ workspaceId, entryId: entry.id });
                  }}
                  size="icon"
                  variant="ghost"
                >
                  <Trash2 className="size-4" />
                  <span className="sr-only">
                    {t("inspector.anonymization.deleteAction")}
                  </span>
                </Button>
              </div>
            </div>
          );
        })}
      </div>
      {!noOpenDocument && matchesReady && detectedGroups.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
            {t("inspector.anonymization.detectedHeading", {
              count: String(
                detectedGroups.reduce((sum, [, rows]) => sum + rows.length, 0),
              ),
            })}
          </div>
          {detectedGroups.map(([label, rows]) => {
            const isOpen = expandedGroups.has(label);
            const activeCount = rows.filter((r) => !r.isExcluded).length;
            return (
              <div className="rounded-md border" key={label}>
                <Button
                  aria-expanded={isOpen}
                  className="w-full"
                  onClick={() => toggleGroup(label)}
                  variant="plain"
                >
                  <span className="hover:bg-muted/50 flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-3 py-2">
                    <span className="flex min-w-0 items-center gap-2">
                      {isOpen ? (
                        <ChevronDown className="text-muted-foreground size-4 shrink-0" />
                      ) : (
                        <ChevronRight className="text-muted-foreground size-4 shrink-0" />
                      )}
                      <TruncatedText className="text-sm font-medium">
                        {formatLabel(label)}
                      </TruncatedText>
                    </span>
                    <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs tabular-nums">
                      {format.number(activeCount)}
                    </span>
                  </span>
                </Button>
                {isOpen && (
                  <ul className="flex flex-col gap-px border-t">
                    {rows.map((row) => (
                      <li
                        className={cn(
                          row.isExcluded
                            ? "text-muted-foreground hover:bg-muted/30 flex items-center justify-between gap-2 px-3 py-1.5 line-through"
                            : "hover:bg-muted/50 flex items-center justify-between gap-2 px-3 py-1.5",
                        )}
                        data-anonymization-canonical={row.canonical}
                        key={row.canonical}
                      >
                        <Button
                          className="min-w-0 flex-1"
                          onClick={() =>
                            selectFromSidebar(row.canonical, label)
                          }
                          variant="plain"
                        >
                          <TruncatedText className="text-xs">
                            {row.canonical}
                          </TruncatedText>
                        </Button>
                        <div className="flex items-center gap-1">
                          {!row.isExcluded && row.count > 0 && (
                            <Tooltip
                              content={t(
                                "inspector.anonymization.termMatchCountAriaLabel",
                                {
                                  count: row.count,
                                },
                              )}
                              render={
                                <span
                                  aria-label={t(
                                    "inspector.anonymization.termMatchCountAriaLabel",
                                    {
                                      count: row.count,
                                    },
                                  )}
                                  className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs tabular-nums"
                                  role="group"
                                />
                              }
                            >
                              {format.number(row.count)}
                            </Tooltip>
                          )}
                          {row.isExcluded ? (
                            <Button
                              aria-label={t(
                                "inspector.anonymization.restoreAction",
                              )}
                              disabled={deleteAllowlistMutation.isPending}
                              disabledReason={t("common.deleting")}
                              onClick={() => {
                                const matches = allowlistByCanonical.get(
                                  row.canonical.toLocaleLowerCase(),
                                );
                                if (!matches) {
                                  return;
                                }
                                for (const entry of matches) {
                                  deleteAllowlistMutation.mutate({
                                    workspaceId,
                                    entryId: entry.id,
                                  });
                                }
                              }}
                              size="icon"
                              title={t("inspector.anonymization.restoreAction")}
                              variant="ghost"
                            >
                              <RotateCcw className="size-3.5" />
                            </Button>
                          ) : (
                            <SplitButton
                              menuDisabled={createAllowlistMutation.isPending}
                              menuLabel={t(
                                "inspector.anonymization.ignoreScopeMenuAriaLabel",
                              )}
                              onPrimaryClick={() => {
                                createAllowlistMutation.mutate({
                                  workspaceId,
                                  entityId,
                                  canonical: row.canonical,
                                  label,
                                  scope: "document",
                                });
                              }}
                              primaryDisabledReason={
                                createAllowlistMutation.isPending
                                  ? t("common.saving")
                                  : undefined
                              }
                              primaryContent="icon"
                              primaryLabel={t(
                                "inspector.anonymization.ignoreAction",
                              )}
                              size="sm"
                              menu={
                                <MenuPopup>
                                  <MenuItem
                                    onClick={() => {
                                      createAllowlistMutation.mutate({
                                        workspaceId,
                                        entityId,
                                        canonical: row.canonical,
                                        label,
                                        scope: "document",
                                      });
                                    }}
                                  >
                                    {t(
                                      "inspector.anonymization.ignoreScopeDocument",
                                    )}
                                  </MenuItem>
                                  <MenuItem
                                    onClick={() => {
                                      createAllowlistMutation.mutate({
                                        workspaceId,
                                        entityId,
                                        canonical: row.canonical,
                                        label,
                                        scope: "workspace",
                                      });
                                    }}
                                  >
                                    {t(
                                      "inspector.anonymization.ignoreScopeAlways",
                                    )}
                                  </MenuItem>
                                </MenuPopup>
                              }
                            >
                              <HideIcon
                                aria-hidden="true"
                                className="size-3.5"
                              />
                            </SplitButton>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
      <AnonymizationContextMenu
        onAnonymize={(selection) => {
          detached(
            addTerm(selection, pendingLabel),
            "anonymization-facet.add-term",
          );
        }}
      />
    </div>
  );
};

const AddTermSubmitButton = ({
  disabled,
  label,
}: {
  disabled: boolean;
  label: string;
}) => {
  const t = useTranslations();
  const { pending } = useFormStatus();
  return (
    <Button
      disabled={disabled || pending}
      disabledReason={
        pending ? t("common.saving") : t("inspector.anonymization.enterTerm")
      }
      size="sm"
      type="submit"
    >
      {label}
    </Button>
  );
};
