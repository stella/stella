import { lazy, Suspense, useRef, useState } from "react";
// The matter vocabulary is editable. Organization entries are read-only
// matches for the current document, never a copy of the firm catalog.
import { useFormStatus } from "react-dom";

import { useMutation } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { normalizeForExclusion } from "@stll/anonymize-chat/normalization";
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
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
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
import { AnonymizationMatchStatus } from "@/components/inspector/anonymization-match-status";
import { normalizeAnonymizationSelection } from "@/components/inspector/anonymization-selection";
import { AnonymizedExportNotice } from "@/components/inspector/anonymized-export-notice";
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
import { useDocumentMaskPolicy } from "@/lib/anonymize/use-document-mask-policy";
import { api } from "@/lib/api";
import { keysOf, normalizeOptionalArray } from "@/lib/arrays";
import { minimumVersions } from "@/lib/browser-support/browser-update";
import { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import {
  AnonymizedExportNoTextError,
  AnonymizedExportPagesChangedError,
  type BlockedExportPages,
  UnsupportedAnonymizedExportError,
} from "@/lib/pdf/anonymized-export-errors";
import { toSafeId } from "@/lib/safe-id";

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

const IGNORE_LABELS = {
  document: "inspector.anonymization.ignoreAction",
  workspace: "inspector.anonymization.ignoreScopeMatter",
} as const satisfies Record<AllowlistScope, TranslationKey>;

const IgnoreActions = ({
  hasDocument,
  pending,
  onIgnore,
}: {
  hasDocument: boolean;
  pending: boolean;
  onIgnore: (scope: AllowlistScope) => void;
}) => {
  const t = useTranslations();
  if (!hasDocument) {
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        disabledReason={t("common.saving")}
        onClick={() => onIgnore("workspace")}
      >
        {t(IGNORE_LABELS.workspace)}
      </Button>
    );
  }
  return (
    <SplitButton
      menuDisabled={pending}
      menuLabel={t("inspector.anonymization.ignoreScopeMenuAriaLabel")}
      onPrimaryClick={() => onIgnore("document")}
      primaryDisabledReason={pending ? t("common.saving") : undefined}
      primaryContent="icon"
      primaryLabel={t(IGNORE_LABELS.document)}
      size="sm"
      menu={
        <MenuPopup>
          {keysOf(IGNORE_LABELS).map((scope) => (
            <MenuItem key={scope} onClick={() => onIgnore(scope)}>
              {t(IGNORE_LABELS[scope])}
            </MenuItem>
          ))}
        </MenuPopup>
      }
    >
      <HideIcon aria-hidden="true" className="size-3.5" />
    </SplitButton>
  );
};

const ExceptionActions = ({
  entries,
  pending,
  onRemove,
}: {
  entries: readonly {
    id: string;
    workspaceId: string | null;
    entityId: string | null;
  }[];
  pending: boolean;
  onRemove: (id: string) => void;
}) => {
  const t = useTranslations();
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      {entries.map((entry) =>
        entry.workspaceId === null ? (
          <span className="text-muted-foreground text-xs" key={entry.id}>
            {t("inspector.anonymization.organizationException")}
          </span>
        ) : (
          <Button
            key={entry.id}
            disabled={pending}
            disabledReason={t("common.deleting")}
            layout="wrap"
            size="sm"
            variant="outline"
            onClick={() => onRemove(entry.id)}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
            {entry.entityId === null
              ? t("inspector.anonymization.removeMatterException")
              : t("inspector.anonymization.removeDocumentException")}
          </Button>
        ),
      )}
    </div>
  );
};

const EMPTY_ANONYMIZATION_ENTRIES = Object.freeze([]);

// Map the anonymizer's English label strings (the pipeline
// emits canonicals like "organization", "phone number") onto
// the existing `common.anonymizationLabels.*` translation keys.
// Detector output not in this map falls back to the raw label
// string so unfamiliar categories still render something
// readable.
const LABEL_TRANSLATION_KEYS = {
  misc: "common.anonymizationLabels.miscellaneous",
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
} as const satisfies Record<string, TranslationKey>;

type LabelOption = keyof typeof LABEL_TRANSLATION_KEYS;
const LABEL_OPTIONS = keysOf(LABEL_TRANSLATION_KEYS);
const DEFAULT_LABEL: LabelOption = "misc";

const isLabelOption = (label: string): label is LabelOption =>
  Object.hasOwn(LABEL_TRANSLATION_KEYS, label);

type AnonymizationFacetProps = {
  /** A Word document exports through a print PDF but has no PDF viewer to scroll. */
  pdfTabId?: string | null;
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

const emptyTermDraft = (): { value: string; label: LabelOption } => ({
  value: "",
  label: DEFAULT_LABEL,
});

/**
 * The term field's draft. Folio selection bridge: picks up PM selections
 * that live in the off-screen hidden PM and aren't visible to
 * `window.getSelection()`. Folio’s selection callback
 * publishes the latest selected text on every selection-bearing transaction;
 * each published selection is a new object. The draft takes one in the render
 * that first sees it (on mount, on a field switch, or as it arrives) and keeps
 * it until the user types or a newer selection lands. A field without a
 * selection leaves the draft alone.
 */
const useTermDraft = ({
  workspaceId,
  activeFieldId,
}: Pick<AnonymizationFacetProps, "workspaceId" | "activeFieldId">) => {
  const [draft, setDraft] = useKeyedState(workspaceId, emptyTermDraft);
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
      setDraft((current) => ({
        value: offeredSelection.text,
        label: current.label,
      }));
    }
  }
  return [draft, setDraft] as const;
};

const useAnonymizationPolicy = ({
  workspaceId,
  entityId,
  activeFieldId,
}: Pick<
  AnonymizationFacetProps,
  "workspaceId" | "entityId" | "activeFieldId"
>) => {
  const {
    policy,
    policyError,
    termsQuery,
    termsQueryView,
    allowlistQuery,
    allowlistQueryView,
    documentMaskQuery,
    documentMaskView,
  } = useDocumentMaskPolicy({
    workspaceId,
    fieldId: activeFieldId,
    entityId,
    enabled: true,
  });
  const allEntries = termsQuery.data?.entries;
  const allowlistEntries = allowlistQuery.data?.entries;
  const organizationMatches =
    policy?.organization.matches ?? EMPTY_ANONYMIZATION_ENTRIES;
  const matchSnapshot = useAnonymizationMatches(activeFieldId);
  const pipelineStatus = useAnonymizationPipelineStatus(activeFieldId);
  const matchesReady = policy !== null && pipelineStatus === "ready";
  const retryPolicy = (fieldId: string) => {
    detached(
      Promise.all([
        termsQuery.refetch(),
        allowlistQuery.refetch(),
        documentMaskQuery.refetch(),
      ]).then(([terms, allowlist, mask]) => {
        if (
          terms.status !== "success" ||
          allowlist.status !== "success" ||
          mask.status !== "success"
        ) {
          return undefined;
        }
        return useInspectorAnonymizationStore
          .getState()
          .retryAnonymizationPipeline(fieldId);
      }),
      "anonymization.retry-policy",
    );
  };
  return {
    termsQuery,
    termsQueryView,
    allowlistQueryView,
    documentMaskView,
    organizationMatches,
    pipelineStatus,
    matchesReady,
    allowlistEntries,
    allEntries,
    matchSnapshot,
    retryPolicy,
    policyError,
  };
};

export const AnonymizationFacet = ({
  pdfTabId,
  workspaceId,
  activeFieldId,
  entityId,
  isVisible = true,
  onOpenFullView,
}: AnonymizationFacetProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const analytics = useAnalytics();
  const formatLabel = (label: string): string => {
    // Older catalogs stored "other" before the runtime adopted "misc".
    const key = label === "other" ? "misc" : label;
    return isLabelOption(key) ? t(LABEL_TRANSLATION_KEYS[key]) : label;
  };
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
      // the same failure twice. `deleteMutation` below has no such caller and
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

  const [draft, setDraft] = useTermDraft({ workspaceId, activeFieldId });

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

  // Only PDF selections are native. DOCX selections arrive through Folio.
  useExternalSyncEffect(() => {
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
      const single = normalizeAnonymizationSelection(selection.toString());
      if (single === null) {
        return;
      }
      setDraft((current) => ({ value: single, label: current.label }));
    };
    document.addEventListener("selectionchange", handler);
    return () => document.removeEventListener("selectionchange", handler);
  }, [setDraft]);

  const addTerm = async (canonical: string) => {
    const trimmed = canonical.trim();
    if (trimmed.length === 0) {
      return;
    }
    try {
      await createMutation.mutateAsync({
        workspaceId,
        entries: [{ canonical: trimmed, label: draft.label }],
      });
      // A context menu can submit its captured selection instead of the field.
      // Even reselecting identical text while saving starts a new draft.
      if (trimmed === draft.value.trim()) {
        setDraft((current) => (current === draft ? emptyTermDraft() : current));
      }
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
  const addSelection = useLatestCallback((selection: string) => {
    detached(addTerm(selection), "anonymization-facet.add-term");
  });
  useExternalSyncEffect(() => {
    if (!isVisible || activeFieldId === null) {
      return undefined;
    }
    return useInspectorAnonymizationStore
      .getState()
      .registerSelectionAction(activeFieldId, addSelection);
  }, [activeFieldId, isVisible, addSelection]);
  const submitTerm = async () => {
    await addTerm(draft.value);
  };

  const {
    termsQuery,
    termsQueryView,
    allowlistQueryView,
    documentMaskView,
    organizationMatches,
    pipelineStatus,
    matchesReady,
    allowlistEntries,
    allEntries,
    matchSnapshot,
    retryPolicy,
    policyError,
  } = useAnonymizationPolicy({ workspaceId, entityId, activeFieldId });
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
      notifyUserError(error, t("errors.actionFailed"));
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
      notifyUserError(error, t("errors.actionFailed"));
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
  const [blockedPages, setBlockedPages] =
    useKeyedState<BlockedExportPages | null>(activeFieldId, null);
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

  const handleDownloadAnonymized = async (
    confirmedBlackout?: BlockedExportPages,
  ) => {
    if (!activeFieldId || !canDownloadAnonymized) {
      return;
    }
    // Fail closed: when the open document changed since its last detection,
    // this starts detection for the current version and the facet leaves its
    // ready state; the user downloads once that run lands.
    if (!confirmAnonymizationDetectionCurrent(activeFieldId)) {
      return;
    }
    setBlockedPages(null);
    setDownloadStatus("running");
    const download = await Result.tryPromise(async () => {
      const [{ downloadAnonymizedFile }, manualRedaction] = await Promise.all([
        import("@/components/inspector/anonymized-file-download"),
        readManualRedaction(activeFieldId),
      ]);
      return await downloadAnonymizedFile({
        confirmedBlackout,
        entityId,
        fieldId: activeFieldId,
        manualRedaction,
        workspaceId,
      });
    }).then((result) => (result.isErr() ? result : result.value));
    setDownloadStatus("idle");
    // Anticipated answers, not failures: say what to do, report nothing.
    if (
      download.isErr() &&
      UnsupportedAnonymizedExportError.is(download.error)
    ) {
      const { pageCount, pageNumbers } = download.error;
      setBlockedPages({ pageCount, pageNumbers });
      return;
    }
    if (
      download.isErr() &&
      AnonymizedExportPagesChangedError.is(download.error)
    ) {
      notifyUserProblem("expected", t("inspector.anonymization.pagesChanged"));
      return;
    }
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
        userErrorFromThrown(download.error, t("errors.actionFailed")),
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
      if (entry.workspaceId !== null && entry.workspaceId !== workspaceId) {
        continue;
      }
      if (entry.entityId !== null && entry.entityId !== entityId) {
        continue;
      }
      const key = normalizeForExclusion(entry.canonical);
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
      exceptions: AllowlistRow[];
    };
    const groups = new Map<string, Row[]>();
    // Neither live detections nor saved exceptions can override organization terms.
    const seen = new Set(
      organizationMatches.map(({ surface }) => normalizeForExclusion(surface)),
    );
    const push = (label: string, canonical: string, count: number) => {
      const key = normalizeForExclusion(canonical);
      const exceptions = normalizeOptionalArray(allowlistByCanonical.get(key));
      // A term added to the vocabulary later must still have a way to remove its exceptions.
      if (
        (!exceptions.length && workspaceCanonicals.has(canonical)) ||
        seen.has(key)
      ) {
        return;
      }
      seen.add(key);
      const row = { canonical, count, exceptions };
      const list = groups.get(label);
      if (list) {
        list.push(row);
      } else {
        groups.set(label, [row]);
      }
    };
    for (const [canonical, count] of matchSnapshot.countByCanonical) {
      push(
        matchSnapshot.labelByCanonical.get(canonical) ?? "other",
        canonical,
        count,
      );
    }
    // Ignored terms disappear from the live detection snapshot.
    for (const [first] of allowlistByCanonical.values()) {
      if (first) {
        push(first.label, first.canonical, 0);
      }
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
        <>
          <QueryViewFeedback view={allowlistQueryView} />
          <QueryViewFeedback view={documentMaskView} />
        </>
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
          <AnonymizedExportNotice
            blockedPages={blockedPages}
            pdfTabId={pdfTabId}
            disabledReason={
              canDownloadAnonymized ? undefined : downloadDisabledReason
            }
            onBlackout={(pages) =>
              detached(
                handleDownloadAnonymized(pages),
                "anonymization-facet.download",
              )
            }
          />
        </div>
      )}
      {env.VITE_FEATURE_PDF_AREA_REDACTION && activeFieldId !== null && (
        <Suspense fallback={null}>
          <ManualRedactionSection fieldId={activeFieldId} />
        </Suspense>
      )}
      {(pipelineStatus === "error" || policyError) &&
        activeFieldId !== null && (
          <Button
            aria-label={t("common.retry")}
            className="w-full justify-start"
            onClick={() => {
              retryPolicy(activeFieldId);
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
            aria-label={t("inspector.anonymization.addPlaceholder")}
            autoComplete="off"
            disabled={createMutation.isPending}
            onChange={(event) =>
              setDraft({ value: event.target.value, label: draft.label })
            }
            placeholder={t("inspector.anonymization.addPlaceholder")}
            value={draft.value}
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
                  setDraft((current) => ({
                    value: current.value,
                    label: next,
                  }));
                }
              }}
              value={draft.label}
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
              disabled={draft.value.trim().length === 0}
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
                <DestructiveConfirm
                  cancelLabel={t("common.cancel")}
                  confirmLabel={t("inspector.anonymization.deleteAction")}
                  description={t("inspector.anonymization.deleteConsequence")}
                  describeFailure={(error) =>
                    describeUserError(error, t("errors.actionFailed"))
                  }
                  onConfirm={async () => {
                    await deleteMutation.mutateAsync({
                      workspaceId,
                      entryId: entry.id,
                    });
                    return "done";
                  }}
                  title={t("common.deleteNamedTitle", {
                    name: entry.canonical,
                  })}
                  trigger={
                    <Button
                      disabled={deleteMutation.isPending}
                      disabledReason={t("common.deleting")}
                      size="icon"
                      variant="ghost"
                    >
                      <Trash2 className="size-4" />
                      <span className="sr-only">
                        {t("inspector.anonymization.deleteAction")}
                      </span>
                    </Button>
                  }
                />
              </div>
            </div>
          );
        })}
      </div>
      {organizationMatches.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
            {t("inspector.anonymization.matchedOrganizationTermsHeading", {
              count: String(organizationMatches.length),
            })}
          </h4>
          <ul className="flex flex-col gap-1">
            {organizationMatches.map(({ surface, label }) => (
              <li className="flex min-w-0 flex-col" key={surface}>
                <TruncatedText className="text-sm font-medium">
                  {surface}
                </TruncatedText>
                <span className="text-muted-foreground text-xs">
                  {formatLabel(label)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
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
            const activeCount = rows.filter(
              (r) => r.exceptions.length === 0,
            ).length;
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
                          row.exceptions.length > 0
                            ? "text-muted-foreground hover:bg-muted/30 flex flex-col items-start gap-1 px-3 py-1.5"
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
                          <TruncatedText
                            className={cn(
                              "text-xs",
                              row.exceptions.length > 0 && "line-through",
                            )}
                          >
                            {row.canonical}
                          </TruncatedText>
                        </Button>
                        <div className="flex max-w-full min-w-0 items-center gap-1">
                          {row.exceptions.length === 0 && row.count > 0 && (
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
                          {row.exceptions.length > 0 ? (
                            <ExceptionActions
                              entries={row.exceptions}
                              pending={deleteAllowlistMutation.isPending}
                              onRemove={(entryId) =>
                                deleteAllowlistMutation.mutate({
                                  workspaceId,
                                  entryId,
                                })
                              }
                            />
                          ) : (
                            <IgnoreActions
                              hasDocument={entityId !== null}
                              pending={createAllowlistMutation.isPending}
                              onIgnore={(scope) =>
                                createAllowlistMutation.mutate({
                                  workspaceId,
                                  entityId,
                                  canonical: row.canonical,
                                  label,
                                  scope,
                                })
                              }
                            />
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
