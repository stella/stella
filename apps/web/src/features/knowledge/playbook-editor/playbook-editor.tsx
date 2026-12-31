import type { ReactElement, RefObject } from "react";
import { useId, useRef, useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  normalizeApiError,
} from "@stll/api-contract";
import type { ApiErrorInput } from "@stll/api-contract";
import { isolatedText } from "@stll/api-contract/display-name";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { useElementSize } from "@stll/ui/effects-dom";
import { Heading } from "@stll/ui/heading";
import { ChevronDownIcon, ListIcon, PlusIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { ListGroupHeader } from "@stll/ui/list";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { ReorderHandle, ReorderList } from "@stll/ui/reorder-handle";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Sheet, SheetHeader, SheetPanel, SheetPopup } from "@stll/ui/sheet";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import { useReferencePassageTexts } from "@/components/ai-suggestions/document-review-passage-texts";
import { BlockingFields } from "@/components/blocking-form";
import { EditConflict } from "@/components/edit-conflict";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { LeaveConfirmDialog } from "@/features/knowledge/leave-confirm-dialog";
import type { PlaybookSnapshot } from "@/features/knowledge/playbook-editor/playbook-editor-sync.logic";
import {
  canAutosave,
  draftToAdopt,
  resolveLocalPlaybookIntent,
  resolvePaneSaveStatus,
  resolveSavedPlaybookState,
  resolveServerFollow,
} from "@/features/knowledge/playbook-editor/playbook-editor-sync.logic";
import { PlaybookEditorToolbar } from "@/features/knowledge/playbook-editor/playbook-editor-toolbar";
import type { TourAttributes } from "@/features/knowledge/playbook-editor/playbook-editor-toolbar";
import type {
  FresherDetail,
  PlaybookDraft,
  PositionSourceLookup,
} from "@/features/knowledge/playbook-editor/playbook-editor.logic";
import {
  buildPlaybookSavePayload,
  changedPlaybookRules,
  createPlaybookBaseline,
  detailSeedGate,
  hasPlaybookDraftChanges,
  hasResolvedPositionSources,
  invalidPositionIds,
  isSameDraftReference,
  latchedSeedGate,
  refetchSupersededDetail,
  resolveDetailSeed,
  resolvePlaybookScrollTop,
  resolvePositionSources,
  toPositionSourceLookup,
} from "@/features/knowledge/playbook-editor/playbook-editor.logic";
import {
  clearPlaybookPaneDraft,
  readParkedPlaybookPane,
  useParkedPlaybookPaneSavePending,
} from "@/features/knowledge/playbook-editor/playbook-pane-parking";
import type { ParkedPlaybookPane } from "@/features/knowledge/playbook-editor/playbook-pane-parking";
import { PlaybookVersionHistorySheet } from "@/features/knowledge/playbook-editor/playbook-version-history-sheet";
import { PositionEditor } from "@/features/knowledge/playbook-editor/position-editor";
import {
  usePlaybookDetailSaveSubscription,
  usePlaybookSaveQueue,
} from "@/features/knowledge/playbook-editor/use-playbook-save-queue";
import type {
  SaveOutcome,
  SendSaveArgs,
} from "@/features/knowledge/playbook-editor/use-playbook-save-queue";
import { usePermissions } from "@/hooks/use-permissions";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import {
  APIError,
  isUnconfirmedWriteError,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { userErrorFromThrown, userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import {
  duplicatePosition,
  extractToGraded,
  gradedToExtract,
  movePlaybookItem,
  newExtractPosition,
  newGradedPosition,
  type Position,
  type PositionErrors,
  positionReferencePassages,
  positionTiers,
  validatePosition,
} from "@/lib/knowledge/playbook-types";
import type { PositionDecisionSummary } from "@/lib/knowledge/position-decisions";
import { readPositionDecisions } from "@/lib/knowledge/position-decisions";
import {
  documentTypesOptions,
  knowledgeKeys,
  playbookDetailOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { usePlaybookNavStore } from "@/stores/knowledge/playbook-nav-store";

import { usePlaybookPaneLifecycle } from "./use-playbook-pane-lifecycle";

const PLAYBOOK_JUMP_TOP_OFFSET_PX = 1;
// Saves from a chat in this browser invalidate the detail at once; this
// brings in the rest (the CLI, MCP, another browser) while an editor is open.
const OPEN_EDITOR_REFETCH_INTERVAL_MS = 30_000;
// Longer than a default error toast: the conflict toast carries the reload
// affordance, so it has to outlive a glance.
const VERSION_CONFLICT_TOAST_TIMEOUT_MS = 10_000;
// A draft save keeps no version, so once this toast goes, a removed
// position is gone for good.
const POSITION_REMOVED_TOAST_TIMEOUT_MS = 10_000;

// A 409 the optimistic-concurrency guard raised, off either channel the
// editor uses: the API client's error field on a direct call, or the `APIError`
// `unwrapApiResponse` throws inside a mutation.
const isApiVersionConflict = (error: ApiErrorInput): boolean =>
  normalizeApiError(error).code === API_VERSION_CONFLICT_ERROR_CODE;

const isThrownVersionConflict = (error: unknown): boolean =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

const isNotFound = (error: unknown): boolean =>
  APIError.is(error) && error.status === 404;

/** Title plus localized detail, shared by the toast and conflict paths. */
type ToastFailure = { title: string; description: string };

// ── Root component ────────────────────────────────────

/**
 * The page's product-tour targets, supplied by the route that runs the tour.
 * The pane has none: a second copy of a target would confuse the tour.
 */
type PlaybookEditorTourAnchors = {
  /** The list breadcrumb; `isDirty` marks it unsafe for the tour to press. */
  back: (isDirty: boolean) => TourAttributes;
  basics: TourAttributes;
  addPosition: TourAttributes;
};

const NO_TOUR_ANCHORS: PlaybookEditorTourAnchors = {
  back: () => ({}),
  basics: {},
  addPosition: {},
};

const NEW_PLAYBOOK_SNAPSHOT: PlaybookSnapshot = {
  draft: {
    name: "",
    description: "",
    documentTypeKey: null,
    perspective: null,
    trigger: null,
    positions: [],
  },
  updatedAt: null,
  status: "draft",
  approvedAt: null,
};

/**
 * Where the editor runs. Everything that differs between the two hosts is
 * derived from this one value.
 *
 * - `page`: the Knowledge page. Explicit Save, a back button, the breadcrumb,
 *   a route navigation blocker, product-tour anchors, and a version-conflict
 *   toast.
 * - `pane`: an inspector tab beside a chat. A draft saves itself after a
 *   pause in editing; a newer server version is merged into the user's edits
 *   instead of raising a conflict; the tab header closes it.
 */
type PlaybookEditorHost =
  | {
      type: "page";
      onBack: () => void;
      onSaved: () => void;
      /** Checks a contract against the saved playbook of this name. */
      onCheck?: ((name: string) => void) | undefined;
      tourAnchors: PlaybookEditorTourAnchors;
    }
  | {
      type: "pane";
      tabId: string;
      /** Read on unmount: a closed tab discards its parked state. */
      isTabOpen: (tabId: string) => boolean;
      onClose: () => void;
    };

/** Beside a chat there is none: the chat itself takes the contract. */
const checkOf = (
  host: PlaybookEditorHost,
  name: string,
): (() => void) | undefined => {
  const onCheck = host.type === "page" ? host.onCheck : undefined;
  return onCheck === undefined ? undefined : () => onCheck(name);
};

type PlaybookEditorProps = {
  organizationId: string;
  playbookId: string | null;
  host: PlaybookEditorHost;
};

export const PlaybookEditor = ({
  organizationId,
  playbookId,
  host,
}: PlaybookEditorProps) => {
  if (playbookId === null) {
    return (
      <PlaybookEditorForm
        autosaveQueryKey={null}
        host={host}
        organizationId={organizationId}
        playbookId={null}
        server={NEW_PLAYBOOK_SNAPSHOT}
      />
    );
  }

  return (
    <PlaybookEditorLoader
      host={host}
      organizationId={organizationId}
      playbookId={playbookId}
    />
  );
};

/** Leaving the editor: back to the list on the page, closing the tab in
 *  the pane. */
const leaveEditor = (host: PlaybookEditorHost) => {
  switch (host.type) {
    case "page":
      host.onBack();
      return;
    case "pane":
      host.onClose();
      return;
    default:
      host satisfies never;
      panic(`Unhandled playbook editor host: ${String(host)}`);
  }
};

type PlaybookDetailData = Exclude<
  NonNullable<
    Extract<
      Awaited<ReturnType<ReturnType<typeof api.playbooks>["get"]>>,
      { data: unknown }
    >["data"]
  >,
  Response
>;

type PlaybookChoice = PlaybookSnapshot | "reading" | "failed" | null;

const PlaybookConflictNotice = ({
  readFailure,
  choice,
  mine,
  documentTypes,
  persistedIds,
  canSave,
  onRetry,
  busy,
  onKeep,
  onTake,
  staleDetail,
  behind,
  isDirty,
  onReload,
}: {
  readFailure?: ReactElement | undefined;
  choice: PlaybookChoice;
  persistedIds: ReadonlySet<string>;
  canSave: boolean;
  onRetry: () => void;
  mine: PlaybookDraft;
  documentTypes: readonly { key: string; label: string }[];
  busy: boolean;
  onKeep: (shown: PlaybookSnapshot) => void;
  onTake: (shown: PlaybookSnapshot) => void;
  staleDetail: StaleDetail | undefined;
  behind: boolean;
  isDirty: boolean;
  onReload: (() => void) | undefined;
}) => {
  const t = useTranslations();
  if (choice === null) {
    if (readFailure) {
      return readFailure;
    }
    return staleDetail && (staleDetail.fresher !== "loaded" || behind) ? (
      <StaleDetailNotice
        isDirty={isDirty}
        onReload={onReload}
        staleDetail={staleDetail}
      />
    ) : null;
  }
  if (typeof choice === "string") {
    return (
      <div
        role="alert"
        className="my-3 space-y-2 rounded-lg border p-3 text-sm"
      >
        <p>{t("clauses.playbookConflictTitle")}</p>
        {choice === "reading" ? (
          <p>{t("common.loading")}</p>
        ) : (
          <Button type="button" onClick={onRetry} variant="outline">
            {t("common.retry")}
          </Button>
        )}
      </div>
    );
  }
  const saved = choice.draft;
  const lines: string[] = [];
  const field = (label: string, value: string) => {
    const text = value.trim() || t("common.empty");
    lines.push(`${label}: ${isolatedText(text)}`);
  };
  if (saved.name.trim() !== mine.name.trim()) {
    field(t("common.name"), saved.name);
  }
  if (saved.description.trim() !== mine.description.trim()) {
    field(t("common.description"), saved.description);
  }
  if (saved.documentTypeKey !== mine.documentTypeKey) {
    const typeLabel =
      saved.documentTypeKey === null
        ? t("common.all")
        : documentTypes.find((type) => type.key === saved.documentTypeKey)
            ?.label;
    if (typeLabel) {
      field(t("common.type"), typeLabel);
    } else {
      lines.push(t("clauses.changedDocumentType"));
    }
  }
  if (saved.perspective !== mine.perspective) {
    lines.push(t("clauses.changedPerspective"));
  }
  if ((saved.trigger ?? "manual") !== (mine.trigger ?? "manual")) {
    lines.push(t("clauses.changedTrigger"));
  }
  const count = changedPlaybookRules(saved, mine, persistedIds);
  if (count > 0) {
    lines.push(t("clauses.changedRules", { count }));
  }
  return (
    <EditConflict
      key={choice.updatedAt}
      title={t("clauses.playbookConflictTitle")}
      text={lines.join("\n") || t("common.noChangesToSave")}
      busy={busy}
      onKeep={() => onKeep(choice)}
      canKeep={canSave}
      onTake={() => onTake(choice)}
    />
  );
};

const snapshotFromDetail = (
  detail: PlaybookDetailData,
): PlaybookSnapshot | null => {
  if (!("positions" in detail)) {
    return null;
  }
  return {
    draft: {
      name: detail.name,
      description: detail.description ?? "",
      documentTypeKey: detail.scope?.documentTypeKey ?? null,
      perspective: detail.scope?.perspective ?? null,
      trigger: detail.scope?.trigger ?? null,
      positions: detail.positions.items,
    },
    updatedAt: detail.updatedAt,
    status: detail.status,
    approvedAt: detail.approvedAt,
  };
};

type ReadEditorServerArgs = {
  queryClient: QueryClient;
  organizationId: string;
  playbookId: string | null;
  onReadError: (error: unknown) => void;
};

const readEditorServer = async ({
  queryClient,
  organizationId,
  playbookId,
  onReadError,
}: ReadEditorServerArgs) => {
  if (playbookId === null) {
    return null;
  }
  const options = playbookDetailOptions(organizationId, playbookId);
  const result = await Result.tryPromise({
    try: async () => {
      await queryClient.cancelQueries({
        queryKey: options.queryKey,
        exact: true,
      });
      return await readUnlessOffline(
        async () => await queryClient.query({ ...options, staleTime: 0 }),
      );
    },
    catch: (error) => error,
  });
  if (Result.isError(result)) {
    onReadError(result.error);
    return null;
  }
  return snapshotFromDetail(result.value);
};

const PlaybookEditorLoader = ({
  organizationId,
  playbookId,
  host,
}: {
  organizationId: string;
  playbookId: string;
  host: PlaybookEditorHost;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const parkedWritePending = useParkedPlaybookPaneSavePending(
    host.type === "pane" ? host.tabId : null,
    playbookId,
  );
  const [prevParkedWritePending, setPrevParkedWritePending] =
    useState(parkedWritePending);
  const [parkedSeed, setParkedSeed] = useState(() =>
    parkedWritePending ? ("waiting" as const) : ("ready" as const),
  );
  // Reopening waits for the old owner; parking an active form must not unmount it.
  if (prevParkedWritePending !== parkedWritePending) {
    setPrevParkedWritePending(parkedWritePending);
    if (parkedSeed === "waiting" && !parkedWritePending) {
      setParkedSeed("ready");
    }
  }
  const detailOptions = playbookDetailOptions(organizationId, playbookId);
  // The gate is computed just before the form takes its initial values: at
  // mount, and on each reload (after a version restore or a rejected stale
  // save). For example, reopening the editor right after a save finds the
  // cached detail invalidated but still holding the pre-save content until
  // the refetch completes. Changing `reloadKey` remounts the form so it
  // picks up the new values.
  const [seedState, setSeedState] = useState(() => ({
    reloadKey: 0,
    gate: detailSeedGate(queryClient.getQueryState(detailOptions.queryKey)),
  }));
  const detailQuery = useQuery({
    ...detailOptions,
    refetchInterval: ({ state }) =>
      host.type !== "pane" || isNotFound(state.error)
        ? false
        : OPEN_EDITOR_REFETCH_INTERVAL_MS,
  });
  const detailView = queryView(detailQuery, {
    isEmpty: (detail) => !("positions" in detail),
  });
  const seed = resolveDetailSeed({
    gate: seedState.gate,
    dataUpdatedAt: detailQuery.dataUpdatedAt,
    fetchStatus: detailQuery.fetchStatus,
  });
  // The form has now been filled from the outdated copy. Record that, so a
  // later refetch cannot unmount the form and lose what the user typed.
  const latchedGate = latchedSeedGate(seedState.gate, seed);
  const seedTrigger = `${seedState.reloadKey}:${detailQuery.dataUpdatedAt}:${detailQuery.fetchStatus}`;
  const [prevSeedTrigger, setPrevSeedTrigger] = useState("");
  if (prevSeedTrigger !== seedTrigger) {
    setPrevSeedTrigger(seedTrigger);
    if (latchedGate !== null) {
      setSeedState({ reloadKey: seedState.reloadKey, gate: latchedGate });
    }
  }

  const refetchDetail = () => {
    // If a refetch is already running, wait for it instead of restarting it.
    detached(
      detailQuery.refetch({ cancelRefetch: false }),
      "playbook-editor.refetch-detail",
    );
  };

  const reload = () => {
    const gate = detailSeedGate(
      queryClient.getQueryState(detailOptions.queryKey),
    );
    if (gate.type === "awaiting") {
      refetchDetail();
    }
    setSeedState((current) => ({ reloadKey: current.reloadKey + 1, gate }));
  };

  const readFailure = (
    <div className="flex items-center justify-center gap-2 p-4" role="alert">
      <p className="text-destructive text-sm">
        {t("common.somethingWentWrong")}
      </p>
      <Button onClick={refetchDetail} size="sm" variant="ghost">
        {t("common.retry")}
      </Button>
    </div>
  );

  const leaveButton = (
    <Button onClick={() => leaveEditor(host)} variant="ghost">
      {host.type === "page" ? t("common.goBack") : t("common.close")}
    </Button>
  );

  // Deleted elsewhere (another editor, a chat, the CLI): the form has
  // nothing left to save to.
  if (isNotFound(detailQuery.error)) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 p-8"
        role="status"
      >
        <p className="text-muted-foreground text-sm">
          {t("knowledge.playbooks.deletedElsewhere")}
        </p>
        {leaveButton}
      </div>
    );
  }

  switch (detailView.type) {
    case "pending":
      return (
        <div
          className="flex flex-1 items-center justify-center p-8"
          role="status"
        >
          <p className="text-muted-foreground text-sm">
            {t("knowledge.playbooks.loading")}
          </p>
        </div>
      );
    case "error":
      return readFailure;
    case "empty":
      return (
        <div className="flex flex-1 items-center justify-center p-8">
          {leaveButton}
        </div>
      );
    case "items":
      break;
    default:
      detailView satisfies never;
      return panic("Unhandled playbook detail query state");
  }

  if (
    seed.type === "wait" ||
    (parkedSeed === "waiting" && parkedWritePending)
  ) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <p className="text-muted-foreground text-sm">
          {t("knowledge.playbooks.loading")}
        </p>
      </div>
    );
  }

  const detail = detailView.items;
  const snapshot = snapshotFromDetail(detail);
  if (snapshot === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        {readFailure}
      </div>
    );
  }

  return (
    <PlaybookEditorForm
      readFailure={
        detailView.refetchError !== undefined ? readFailure : undefined
      }
      autosaveQueryKey={host.type === "pane" ? detailOptions.queryKey : null}
      host={host}
      key={seedState.reloadKey}
      // Derived from the org's findings on every read, so it tracks the cache.
      positionDecisions={readPositionDecisions(detail.positionDecisions)}
      // Looked up for this reader on every read, like the decisions above.
      positionSources={toPositionSourceLookup(detail.positionSources)}
      onReload={reload}
      organizationId={organizationId}
      playbookId={playbookId}
      server={snapshot}
      staleDetail={
        seed.type === "stale"
          ? { fresher: seed.fresher, onRetry: refetchDetail }
          : undefined
      }
    />
  );
};

// ── Stale detail notice ───────────────────────────────

type StaleDetail = {
  fresher: FresherDetail;
  onRetry: () => void;
};

/**
 * Shown above a form that was filled from an outdated detail. Retry only
 * refetches; it does not touch the form. Once a fresh copy has loaded, the
 * user chooses when to reload the form with it, so a retry that fails again
 * loses none of their edits.
 */
const StaleDetailNotice = ({
  staleDetail: { fresher, onRetry },
  isDirty,
  onReload,
}: {
  staleDetail: StaleDetail;
  isDirty: boolean;
  onReload: (() => void) | undefined;
}) => {
  const t = useTranslations();
  switch (fresher) {
    case "unavailable": {
      return (
        <ReviewOutOfDateNotice
          actionLabel={t("common.retry")}
          onAction={onRetry}
          reasons={[
            {
              id: "stale-detail",
              label: t("knowledge.playbooks.staleCopy.unavailable"),
            },
          ]}
        />
      );
    }
    case "loading": {
      return (
        <ReviewOutOfDateNotice
          reasons={[
            {
              id: "stale-detail",
              label: t("knowledge.playbooks.staleCopy.unavailable"),
            },
          ]}
        />
      );
    }
    case "loaded": {
      return (
        <ReviewOutOfDateNotice
          // Reloading replaces the form with the server's copy. If there are
          // unsaved edits, label the button "discard changes" to say so.
          actionLabel={
            isDirty
              ? t("knowledge.playbooks.discardChanges")
              : t("common.reload")
          }
          onAction={onReload}
          reasons={[
            {
              id: "stale-detail",
              label: t("knowledge.playbooks.staleCopy.loaded"),
            },
          ]}
        />
      );
    }
    default: {
      fresher satisfies never;
      return panic(`Unhandled stale detail state: ${String(fresher)}`);
    }
  }
};

// ── Editor form ───────────────────────────────────────

// Long enough that typing a sentence does not save once per word; short
// enough that the model's next read sees what the user just changed.
const AUTOSAVE_DELAY_MS = 2000;

const SERVER_FOLLOW_BY_HOST = {
  page: "keep",
  pane: "rebase",
} as const satisfies Record<PlaybookEditorHost["type"], "keep" | "rebase">;

type SaveRequestState = "idle" | "in-flight" | "failed";

/** What the form starts from: a parked pane state, or a server version. */
type FormSeed = Omit<ParkedPlaybookPane, "playbookId">;

type SeedFromServerArgs = { server: PlaybookSnapshot; isNew: boolean };

const seedFromServer = ({ server, isNew }: SeedFromServerArgs): FormSeed => {
  // A New Playbook form starts with one empty card the server never carried;
  // the baseline includes it, so the form starts clean.
  const positions =
    isNew && server.draft.positions.length === 0
      ? [newGradedPosition()]
      : server.draft.positions;
  const draft = { ...server.draft, positions };
  return {
    draft,
    updatedAt: server.updatedAt,
    baseline: createPlaybookBaseline(draft),
    status: server.status,
    approvedAt: server.approvedAt,
    detailsOpen: isNew,
    openIds: new Set(positions.slice(0, 1).map((p) => p.sourceId)),
    revealedIds: new Set(),
    leaveState: "saved",
    unacknowledgedDrafts: [],
    scrollTop: 0,
  };
};

// Sentinel for the "every document type" (unscoped) choice; a Select value
// can't be null, so it stands in and maps back to null.
const SCOPE_ALL_VALUE = "__all__";

type PlaybookEditorFormProps = {
  readFailure?: ReactElement | undefined;
  autosaveQueryKey: QueryKey | null;
  organizationId: string;
  playbookId: string | null;
  /** The playbook as the server last returned it, passed on every render:
   *  the form seeds from it at mount and follows it while it has no edits. */
  server: PlaybookSnapshot;
  /** What the org's reviewers did with each position, by `sourceId`; empty
   *  for a playbook that has never been run. */
  positionDecisions?: ReadonlyMap<string, PositionDecisionSummary> | undefined;
  /** The source documents this reader can open; absent for a new playbook,
   *  which has none. */
  positionSources?: PositionSourceLookup | undefined;
  /** Set when the form was filled from an outdated detail because the
   *  refetch did not complete (offline, or the request failed). */
  staleDetail?: StaleDetail | undefined;
  host: PlaybookEditorHost;
  // Only supplied when editing an existing playbook (see
  // `PlaybookEditorLoader`): forces a remount on the freshly refetched
  // definition, after a version restore or a rejected stale save.
  onReload?: () => void;
};

type PlaybookSaveDisabledReasonOptions = {
  pendingMutation: "deleting" | "saving" | null;
  canSave: boolean;
  t: (
    key:
      | "common.deleting"
      | "common.saving"
      | "errors.api.forbidden"
      | "common.noChangesToSave",
  ) => string;
};

const playbookSaveDisabledReason = ({
  pendingMutation,
  canSave,
  t,
}: PlaybookSaveDisabledReasonOptions) => {
  if (pendingMutation === "deleting") {
    return t("common.deleting");
  }
  if (pendingMutation === "saving") {
    return t("common.saving");
  }
  if (!canSave) {
    return t("errors.api.forbidden");
  }
  return t("common.noChangesToSave");
};

// Creation has no revision to update until the new playbook opens.
// Keep the submitted snapshot fixed and return to the last text selection
// on refusal, unless the user has since moved to another control.
const CreationFields = ({
  isEdit,
  pending,
  failed,
  children,
}: {
  isEdit: boolean;
  pending: boolean;
  failed: boolean;
  children: ReactElement;
}) => {
  const selection = useRef<{
    field: HTMLInputElement | HTMLTextAreaElement;
    start: number;
    end: number;
  } | null>(null);
  useLayoutSyncEffect(() => {
    if (pending) {
      return;
    }
    const prior = selection.current;
    selection.current = null;
    if (!failed || !prior?.field.isConnected) {
      return;
    }
    const { field, start, end } = prior;
    const owner = field.ownerDocument;
    if (owner.activeElement === owner.body) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(start, end);
    }
  }, [pending, failed]);
  if (isEdit) {
    return children;
  }
  return (
    <BlockingFields pending={pending}>
      <div
        className="contents"
        onBlurCapture={({ target }) => {
          if (
            (target instanceof HTMLInputElement ||
              target instanceof HTMLTextAreaElement) &&
            target.selectionStart !== null &&
            target.selectionEnd !== null
          ) {
            selection.current = {
              field: target,
              start: target.selectionStart,
              end: target.selectionEnd,
            };
          }
        }}
      >
        {children}
      </div>
    </BlockingFields>
  );
};

const PlaybookTitle = ({
  existing,
  name,
  nameId,
  nameInputRef,
  attemptedSave,
  onNameChange,
}: {
  name: string;
  nameId: string;
  existing: boolean;
  nameInputRef: RefObject<HTMLTextAreaElement | null>;
  attemptedSave: boolean;
  onNameChange: (value: string) => void;
}) => {
  const t = useTranslations();
  const nameMissing = name.trim() === "";
  const shown = name || t("knowledge.playbooks.namePlaceholder");
  return (
    <Heading
      level={1}
      aria-label={existing ? shown : undefined}
      variant="title"
      balance={false}
      className="min-w-0 flex-1 wrap-anywhere"
    >
      <Label className="sr-only" htmlFor={nameId}>
        {t("common.name")}
      </Label>
      <Textarea
        inline
        rows={1}
        aria-invalid={attemptedSave && nameMissing}
        tabIndex={existing ? -1 : undefined}
        className={cn(existing && "peer not-focus-within:sr-only")}
        id={nameId}
        maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
        onChange={(e) => onNameChange(e.target.value.replace(/[\r\n]+/gu, " "))}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        ref={nameInputRef}
        placeholder={t("knowledge.playbooks.namePlaceholder")}
        value={name}
      />

      {existing && <bdi className="peer-focus-within:hidden">{shown}</bdi>}
    </Heading>
  );
};

const PlaybookDetailsToggle = ({
  documentTypes,
  documentTypeKey,
  detailsOpen,
  onToggle,
}: {
  documentTypes: readonly { key: string; label: string }[];
  documentTypeKey: string | null;
  detailsOpen: boolean;
  onToggle: () => void;
}) => {
  const t = useTranslations();
  return (
    <>
      {documentTypeKey === null
        ? t("billing.invoices.allDocuments")
        : (documentTypes.find((type) => type.key === documentTypeKey)?.label ??
          t("common.unavailable"))}
      <Button
        className="ms-auto flex items-center gap-2"
        variant="plain"
        aria-expanded={detailsOpen}
        onClick={onToggle}
      >
        <span className="flex items-center">
          {t("common.details")}
          <span className="grid size-7 place-items-center pointer-coarse:size-11">
            <DisclosureChevron className="size-4" open={detailsOpen} />
          </span>
        </span>
      </Button>
    </>
  );
};

const usePinnedToolbar = (page: boolean) => {
  // On narrow pages only the actions stay pinned. Reserve the actual height
  // for focus and outline jumps, including when a translation wraps.
  const [header, setHeader] = useState<HTMLDivElement | null>(null);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const headerSize = useElementSize(header);
  const actionsSize = useElementSize(actions);
  const pinnedHeight = page
    ? Math.max(headerSize?.height ?? 0, actionsSize?.height ?? 0)
    : 0;
  return {
    headerRef: page ? setHeader : null,
    actionsRef: page ? setActions : null,
    pinnedHeight,
  };
};

const PlaybookEditorForm = ({
  readFailure,
  autosaveQueryKey,
  organizationId,
  playbookId,
  server,
  positionDecisions,
  positionSources,
  staleDetail,
  host,
  onReload,
}: PlaybookEditorFormProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const isEdit = playbookId !== null;
  const canSave = usePermissions(
    isEdit ? { playbook: ["update"] } : { playbook: ["create"] },
  );
  const canDelete = usePermissions({ playbook: ["delete"] });
  const canApprove = usePermissions({ playbook: ["approve"] });
  const scrollRef = useRef<HTMLDivElement>(null);
  const { headerRef, actionsRef, pinnedHeight } = usePinnedToolbar(
    host.type === "page",
  );
  const scrollTopRef = useRef(0);
  const nameInputRef = useRef<HTMLTextAreaElement>(null);
  // The page and a pane can show the same playbook at once, so field ids are
  // scoped to this form.
  const fieldIdPrefix = useId();
  const nameId = `${fieldIdPrefix}-name`;
  const descriptionId = `${fieldIdPrefix}-description`;
  const documentTypeId = `${fieldIdPrefix}-document-type`;
  // The page leaves the editor by navigating, and the route blocker below is
  // the one place that asks about unsaved work. An exit with nothing left to
  // lose (the save went through, the playbook is gone) says so here first,
  // because the form still reads as dirty until it renders again.
  const settledExitRef = useRef(false);
  const tourAnchors = host.type === "page" ? host.tourAnchors : NO_TOUR_ANCHORS;

  // A pane that was left for another inspector tab comes back as it was.
  const [initial] = useState(() =>
    host.type === "pane" && playbookId !== null
      ? (readParkedPlaybookPane(host.tabId, playbookId) ??
        seedFromServer({ server, isNew: false }))
      : seedFromServer({ server, isNew: playbookId === null }),
  );
  // The token and the baseline share one state because they move together:
  // on this form's own saves, or with the content when the form takes a newer
  // server version. A token that moved alone would pair with a stale draft,
  // and the next save, a full replace, would silently drop the other writer's
  // change instead of meeting the version conflict.
  // The cache updates before `server` re-renders. The count and the token come
  // from one cached state, so a new read is never judged by the old token.
  const readCachedDetail = () => {
    if (playbookId === null) {
      return { readCount: 0, updatedAt: null };
    }
    const state = queryClient.getQueryState(
      playbookDetailOptions(organizationId, playbookId).queryKey,
    );
    const detail = state?.data;
    return {
      readCount: state?.dataUpdateCount ?? 0,
      updatedAt:
        detail !== undefined && "updatedAt" in detail ? detail.updatedAt : null,
    };
  };
  const cachedDetail = readCachedDetail();
  const [failedReadCount, setFailedReadCount] = useState(
    cachedDetail.readCount,
  );
  const [persisted, setPersisted] = useState(() => ({
    updatedAt: initial.updatedAt,
    baseline: initial.baseline,
  }));
  const [choice, setChoice] = useState<PlaybookChoice>(null);
  const updatedAt = persisted.updatedAt;
  const baseline = persisted.baseline;
  const [name, setName] = useState(initial.draft.name);
  const [description, setDescription] = useState(initial.draft.description);
  const [perspective, setPerspective] = useState(initial.draft.perspective);
  const [trigger, setTrigger] = useState(initial.draft.trigger);
  const [status, setStatus] = useState(initial.status);
  const [approvedAt, setApprovedAt] = useState(initial.approvedAt);
  const [versionHistoryOpen, setVersionHistoryOpen] = useState(false);
  const [positions, setPositions] = useState(initial.draft.positions);
  const [detailsOpen, setDetailsOpen] = useState(initial.detailsOpen);
  const outlineTitleId = useId();
  const outlineTitle = useRef<HTMLHeadingElement>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [openIds, setOpenIds] = useState(initial.openIds);
  // Cards that show their errors before any save attempt (see
  // `revealErrorsOnLeave`).
  const [revealedIds, setRevealedIds] = useState(initial.revealedIds);
  const editedIdsRef = useRef(new Set<string>());
  const undoToastIdsRef = useRef<string[]>([]);
  const [attemptedSave, setAttemptedSave] = useState(false);
  const [pendingMutation, setPendingMutation] = useState<
    "saving" | "deleting" | null
  >(null);
  const saving = pendingMutation !== null;
  const saveDisabledReason = playbookSaveDisabledReason({
    pendingMutation,
    canSave,
    t,
  });
  const [saveRequest, setSaveRequest] = useState<SaveRequestState>(() =>
    initial.leaveState === "save-failed" ? "failed" : "idle",
  );
  // A playbook being deleted takes no more autosaves.
  const deletionRef = useRef<"idle" | "in-flight" | "deleted">("idle");
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Non-null while confirming a graded → extract conversion that would drop
  // authored tiers.
  const [convertConfirmId, setConvertConfirmId] = useState<string | null>(null);
  // Which document type this playbook runs for (null = every document). A
  // files-table run gates the materialized columns on the Document Type
  // classifier, so this is what makes "a different playbook per type" work.
  const [documentTypeKey, setDocumentTypeKey] = useState(
    initial.draft.documentTypeKey,
  );
  const documentTypesDataQuery = useQuery(documentTypesOptions(organizationId));
  const documentTypesDataView = queryView(documentTypesDataQuery);
  useQueryViewError(documentTypesDataView, "PlaybookEditorForm:query");
  const documentTypesData =
    documentTypesDataView.type === "items"
      ? documentTypesDataView.items
      : undefined;
  const documentTypes = documentTypesData ? documentTypesData.items : [];

  const setNavOpen = usePlaybookNavStore((s) => s.setOpen);
  const clearNav = usePlaybookNavStore((s) => s.clear);

  const displayName = name.trim() || t("knowledge.playbooks.createPlaybook");

  const draft: PlaybookDraft = {
    name,
    description,
    documentTypeKey,
    perspective,
    trigger,
    positions,
  };
  const {
    queueSave,
    flushOnLeave: queueFinalDraft,
    hasPendingSave,
    pendingSaveCount,
    unacknowledgedDrafts,
    clearUnacknowledgedDrafts,
  } = usePlaybookSaveQueue({
    updatedAt,
    initialUnacknowledgedDrafts: initial.unacknowledgedDrafts,
    sendSave: async (args) => await sendSave(args),
    onFailed: () => {
      setFailedReadCount(readCachedDetail().readCount);
      setSaveRequest("failed");
    },
  });
  const changedFromBaseline = hasPlaybookDraftChanges({
    baseline,
    current: draft,
  });
  const { isDirty, verifiedUnchanged } = resolveLocalPlaybookIntent({
    unacknowledgedDrafts,
    pendingSaveCount,
    changedFromBaseline,
    serverUpdatedAt: cachedDetail.updatedAt,
    updatedAt,
    readCount: cachedDetail.readCount,
    failedReadCount,
  });
  if (verifiedUnchanged) {
    clearUnacknowledgedDrafts();
  }

  /** Takes a server version's token and baseline, with `next` as the draft. */
  const adoptServerVersion = (next: PlaybookDraft, shown = server) => {
    setName(next.name);
    setDescription(next.description);
    setDocumentTypeKey(next.documentTypeKey);
    setPerspective(next.perspective);
    setTrigger(next.trigger);
    setPositions(next.positions);
    setPersisted({
      updatedAt: shown.updatedAt,
      baseline: createPlaybookBaseline(shown.draft),
    });
    setStatus(shown.status);
    setApprovedAt(shown.approvedAt);
  };

  // Another writer (a chat, an agent, a second editor) saved a newer version.
  // A form without edits takes it in place: cards are keyed by `sourceId`, so
  // expanded cards and scroll position hold. A form with edits rebases them
  // onto it in the pane; on the page it keeps them and its next save meets
  // the version conflict. Setting state during render settles before paint.
  const serverFollow = resolveServerFollow({
    formUpdatedAt: updatedAt,
    serverUpdatedAt: server.updatedAt,
    isDirty,
  });
  // A refetch may see our committed write before its response arrives.
  // Keep the last acknowledged baseline so a pending revert remains local intent.
  const adopted = draftToAdopt({
    pendingSaveCount,
    follow: serverFollow,
    whenBehind: SERVER_FOLLOW_BY_HOST[host.type],
    baseline: baseline.draft,
    local: draft,
    server: server.draft,
    unacknowledgedDrafts,
  });
  if (adopted !== null && choice === null) {
    adoptServerVersion(adopted);
    clearUnacknowledgedDrafts();
  }

  const navigationBlocker = useUnsavedWork({
    surface: "playbook-editor",
    // The pane closes with its tab rather than on navigation; only a browser
    // close or hard reload would lose its unsaved work.
    ...(host.type === "page"
      ? {
          guard: "confirm-navigation",
          shouldBlockNavigation: () => !settledExitRef.current,
        }
      : { guard: "unload" }),
    isDirty: host.type === "page" && isDirty,
  });

  const onBack = host.type === "page" ? host.onBack : null;
  // Unsaved edits are asked about by the navigation blocker, which Back
  // trips like any other way out of the page.
  const requestBack = useLatestCallback(() => {
    onBack?.();
  });

  // Publish the open playbook to the breadcrumb (Knowledge › Playbooks › Name)
  // and wire its list crumb back through the in-page back affordance. The
  // pane sits beside another page and does not own its breadcrumb.
  useExternalSyncEffect(() => {
    if (host.type !== "page") {
      return undefined;
    }
    setNavOpen({
      id: playbookId ?? "new",
      name: displayName,
      exit: requestBack,
      exitAttributes: tourAnchors.back(isDirty),
    });
    return () => clearNav();
  }, [
    host.type,
    playbookId,
    displayName,
    requestBack,
    setNavOpen,
    clearNav,
    tourAnchors,
    isDirty,
  ]);

  const invalidIds = invalidPositionIds({
    positions,
    persistedIds: baseline.persistedIds,
  });
  const invalidIdSet = new Set(invalidIds);
  const nameMissing = name.trim() === "";
  const errorsById = new Map(
    positions.map((position): [string, PositionErrors] => [
      position.sourceId,
      invalidIdSet.has(position.sourceId) ? validatePosition(position) : {},
    ]),
  );
  const autosaves = canAutosave({
    host: host.type,
    exists: playbookId !== null,
    status,
    canUpdate: canSave,
  });

  // One read for the whole card list: a reference position quotes passages by
  // id, and the words come from the matters those references live in.
  const passageTexts = useReferencePassageTexts(
    positionReferencePassages(positions),
  );

  const setOpen = (sourceId: string, open: boolean) => {
    setOpenIds((prev) => {
      const next = open ? new Set<string>() : new Set(prev);
      if (open) {
        next.add(sourceId);
      } else {
        next.delete(sourceId);
      }
      return next;
    });
  };

  const updatePosition = (sourceId: string, next: Position) => {
    scheduleAutosaveFromEdit();
    editedIdsRef.current.add(sourceId);
    setPositions((prev) =>
      prev.map((p) => (p.sourceId === sourceId ? next : p)),
    );
  };

  // In the pane, a card's errors show once the user has edited it and moved
  // on; a card just added stays quiet until then.
  const revealErrorsOnLeave = (sourceId: string) => {
    if (host.type !== "pane" || !editedIdsRef.current.has(sourceId)) {
      return;
    }
    setRevealedIds((prev) =>
      prev.has(sourceId) ? prev : new Set(prev).add(sourceId),
    );
  };

  const removePosition = (sourceId: string) => {
    scheduleAutosaveFromEdit();
    const index = positions.findIndex((p) => p.sourceId === sourceId);
    const removed = positions[index];
    setPositions((prev) => prev.filter((p) => p.sourceId !== sourceId));
    // The pane autosaves the removal, so it offers an undo.
    if (host.type !== "pane" || removed === undefined) {
      return;
    }
    undoToastIdsRef.current.push(
      stellaToast.add({
        title: t("knowledge.playbooks.positionRemoved"),
        timeout: POSITION_REMOVED_TOAST_TIMEOUT_MS,
        action: {
          label: t("common.undo"),
          onClick: () => {
            scheduleAutosaveFromEdit();
            setPositions((prev) =>
              prev.some((p) => p.sourceId === sourceId)
                ? prev
                : prev.toSpliced(Math.min(index, prev.length), 0, removed),
            );
          },
        },
      }),
    );
  };

  const addPosition = (mode: "graded" | "extract") => {
    scheduleAutosaveFromEdit();
    const position =
      mode === "graded" ? newGradedPosition() : newExtractPosition();
    setPositions((prev) => [...prev, position]);
    setOpen(position.sourceId, true);
  };

  const duplicateAt = (sourceId: string) => {
    const index = positions.findIndex((p) => p.sourceId === sourceId);
    const original = positions[index];
    if (!original) {
      return;
    }
    scheduleAutosaveFromEdit();
    const copy = duplicatePosition(original);
    setPositions((prev) => {
      const at = prev.findIndex((p) => p.sourceId === sourceId);
      return at === -1 ? [...prev, copy] : prev.toSpliced(at + 1, 0, copy);
    });
    setOpen(copy.sourceId, true);
  };

  const convertMode = (sourceId: string) => {
    const position = positions.find((p) => p.sourceId === sourceId);
    if (!position) {
      return;
    }
    if (position.mode === "extract") {
      updatePosition(sourceId, extractToGraded(position));
      return;
    }
    const tiers = positionTiers(position);
    // A reference standard always carries content (its passages are the
    // standard), so converting it to an extract position always confirms.
    const hasStandardContent =
      tiers === null ||
      tiers.acceptable.rules.length > 0 ||
      tiers.fallback.entries.length > 0 ||
      tiers.notAcceptable.rules.length > 0 ||
      tiers.acceptable.ideal !== undefined;
    if (hasStandardContent) {
      setConvertConfirmId(sourceId);
      return;
    }
    updatePosition(sourceId, gradedToExtract(position));
  };

  const confirmConvertToExtract = () => {
    if (convertConfirmId === null) {
      return;
    }
    const position = positions.find((p) => p.sourceId === convertConfirmId);
    if (position?.mode === "graded") {
      updatePosition(convertConfirmId, gradedToExtract(position));
    }
    setConvertConfirmId(null);
  };

  const movePosition = (from: number, to: number) => {
    const source = positions[from];
    const target = positions[to];
    if (!canSave || !source || !target || source === target) {
      return;
    }
    scheduleAutosaveFromEdit();
    setPositions((prev) => {
      const start = prev.findIndex((p) => p.sourceId === source.sourceId);
      const end = prev.findIndex((p) => p.sourceId === target.sourceId);
      return movePlaybookItem(prev, start, end) ?? prev;
    });
  };

  const scrollToPosition = (sourceId: string) => {
    requestAnimationFrame(() => {
      const container = scrollRef.current;
      const target = container?.querySelector<HTMLElement>(
        `[data-position-id="${CSS.escape(sourceId)}"]`,
      );
      if (!container || !target) {
        return;
      }
      container.scrollTo({
        behavior: "smooth",
        top: resolvePlaybookScrollTop({
          containerScrollTop: container.scrollTop,
          containerTop: container.getBoundingClientRect().top,
          targetTop: target.getBoundingClientRect().top,
          topOffset: pinnedHeight + PLAYBOOK_JUMP_TOP_OFFSET_PX,
        }),
      });
    });
  };

  const jumpToPosition = (sourceId: string) => {
    setOpen(sourceId, true);
    scrollToPosition(sourceId);
  };

  // The pane rebases. The page keeps the refused draft and pins the
  // decision to the exact read shown beside it, never just a fresh token.
  const offerChoice = async (id: string) => {
    setChoice("reading");
    const fresh = await refetchSupersededDetail(
      queryClient,
      playbookDetailOptions(organizationId, id).queryKey,
    );
    if (fresh !== null && "positions" in fresh) {
      const shown = snapshotFromDetail(fresh);
      if (shown?.updatedAt) {
        setChoice(shown);
        return;
      }
    }
    setChoice("failed");
  };
  const retryChoice = () => {
    if (playbookId !== null) {
      detached(offerChoice(playbookId), "playbook-editor.retry-conflict");
    }
  };
  const takeChoice = (shown: PlaybookSnapshot) => {
    if (shown !== choice || saving) {
      return;
    }
    if (
      server.updatedAt !== shown.updatedAt ||
      readCachedDetail().updatedAt !== shown.updatedAt
    ) {
      retryChoice();
      return;
    }
    adoptServerVersion(shown.draft, shown);
    clearUnacknowledgedDrafts();
    setSaveRequest("idle");
    setChoice(null);
  };

  const reportVersionConflict = (
    failure: ToastFailure,
    refused: "save" | "approval",
  ) => {
    if (host.type === "pane") {
      if (playbookId !== null) {
        detached(
          refetchSupersededDetail(
            queryClient,
            playbookDetailOptions(organizationId, playbookId).queryKey,
          ),
          "playbook-editor.refetch-for-rebase",
        );
      }
      if (refused === "approval" || !autosaves) {
        notifyUserProblem("expected", failure.title, {
          description: failure.description,
        });
      }
      return;
    }
    if (playbookId !== null && refused === "save") {
      detached(
        offerChoice(playbookId),
        "playbook-editor.refetch-after-conflict",
      );
      return;
    }
    notifyUserProblem("expected", failure.title, {
      description: failure.description,
      ...(onReload
        ? {
            action: {
              // Reloading swaps in the server's copy, so name it for what it
              // costs while the draft still holds unsaved edits.
              label: isDirty
                ? t("knowledge.playbooks.discardChanges")
                : t("common.reload"),
              onClick: onReload,
            },
          }
        : {}),
      timeout: VERSION_CONFLICT_TOAST_TIMEOUT_MS,
    });
  };

  /**
   * Sends one save and records its outcome. Shared by the Save button and
   * autosave; only the toasts around it differ.
   */
  const sendSave = async ({
    savedDraft,
    expectedUpdatedAt,
  }: SendSaveArgs): Promise<SaveOutcome> => {
    // The one place the save body is built — the same builder the dirty
    // check fingerprints, so a field can never be saved without being tracked.
    const payload = buildPlaybookSavePayload({
      draft: savedDraft,
      persistedIds: baseline.persistedIds,
    });
    // Each branch awaits its own API call and inspects `.error` before
    // touching `.data`: the client resolves rather than throwing, so a failed
    // request reads as success anywhere the response is not checked.
    const response =
      playbookId === null
        ? await idempotentSubmit.run({
            operation: "api.playbooks",
            body: payload,
            send: async (creationPayload, replay) =>
              api.playbooks.post(creationPayload, replay),
          })
        : await api
            .playbooks({
              playbookId: toSafeId<"playbookDefinition">(playbookId),
            })
            .put({
              ...payload,
              expectedUpdatedAt:
                expectedUpdatedAt ??
                panic("An existing playbook must have a version"),
            });
    if (response.error) {
      return isApiVersionConflict(response.error)
        ? { type: "conflict", error: response.error }
        : { type: "failed", error: response.error };
    }
    const savedAt =
      "updatedAt" in response.data ? response.data.updatedAt : null;
    // What was just persisted is the new clean state; the draft may have moved
    // on during the request, and comparing against this snapshot keeps those
    // later keystrokes dirty. A newer token a rebase already took stays.
    setPersisted((current) =>
      resolveSavedPlaybookState({ current, savedAt, savedDraft }),
    );
    recordSave(savedDraft, savedAt);
    // Every update returns the playbook to draft.
    setStatus("draft");
    setApprovedAt(null);
    detached(
      queryClient.invalidateQueries({
        queryKey: knowledgeKeys.playbooks.all(organizationId),
      }),
      "playbook-editor.invalidate",
    );
    return { type: "saved", updatedAt: savedAt };
  };

  const saveFailure = (error: ApiErrorInput): ToastFailure => ({
    title: t("knowledge.playbooks.saveFailed"),
    description: userErrorMessage(error, t("common.unexpectedError")),
  });

  const notifySaveFailed = (error: ApiErrorInput) => {
    detached(
      queryClient.invalidateQueries({
        queryKey: knowledgeKeys.playbooks.all(organizationId),
      }),
      "playbook-editor.verify-failed-save",
    );
    const failure = saveFailure(error);
    notifyUserError(toAPIError(error), failure.title, {
      description: failure.description,
    });
  };

  const revealInvalidPositions = () => {
    setAttemptedSave(true);
    // Expand every position that still has an error so the inline messages
    // are visible, not hidden inside a collapsed card.
    setOpenIds((prev) => {
      const next = new Set(prev);
      for (const id of invalidIds) {
        next.add(id);
      }
      return next;
    });
    const first = invalidIds.at(0);
    if (first !== undefined) {
      scrollToPosition(first);
    }
  };

  /** The pane's "not saved" status, pressed: shows what holds the save. */
  const showProblems = () => {
    revealInvalidPositions();
    if (nameMissing && invalidIds.length === 0) {
      nameInputRef.current?.focus();
    }
  };

  /** The Save button: validates with toasts, then saves. */
  const handleSave = async (shown?: PlaybookSnapshot): Promise<boolean> => {
    if (
      !canSave ||
      saving ||
      (choice !== null && (!shown?.updatedAt || shown !== choice))
    ) {
      return false;
    }
    if (nameMissing) {
      setAttemptedSave(true);
      notifyUserProblem("expected", t("knowledge.playbooks.nameRequired"));
      return false;
    }
    if (invalidIds.length > 0) {
      revealInvalidPositions();
      notifyUserProblem(
        "expected",
        t("knowledge.playbooks.fixErrorsBeforeSaving"),
      );
      return false;
    }

    setPendingMutation("saving");
    const { outcome } = await queueSave(draft, shown?.updatedAt ?? undefined);
    setPendingMutation(null);
    setSaveRequest(outcome.type === "saved" ? "idle" : "failed");
    switch (outcome.type) {
      case "saved":
        setChoice(null);
        stellaToast.add({
          type: "success",
          title: isEdit
            ? t("knowledge.playbooks.updated")
            : t("knowledge.playbooks.created"),
        });
        return true;
      case "conflict":
        detached(recordFailure(), "playbook-editor.verify-parked-save");
        reportVersionConflict(saveFailure(outcome.error), "save");
        return false;
      case "failed":
        detached(recordFailure(), "playbook-editor.verify-parked-save");
        notifySaveFailed(outcome.error);
        return false;
      default:
        outcome satisfies never;
        return panic(`Unhandled save outcome: ${String(outcome)}`);
    }
  };

  const isAutosaveDue = (origin: "automatic" | "retry") =>
    deletionRef.current === "idle" &&
    (origin === "retry" || saveRequest !== "failed") &&
    autosaves &&
    (isDirty || hasPendingSave()) &&
    !nameMissing &&
    invalidIds.length === 0;

  /** Saves the pane's draft. The status line reports it; only a failure
   *  also raises a toast. */
  const runAutosave = async (origin: "automatic" | "retry" = "automatic") => {
    if (!isAutosaveDue(origin)) {
      return;
    }
    setSaveRequest("in-flight");
    const { outcome, isLatest } = await queueSave(draft);
    switch (outcome.type) {
      case "saved":
        break;
      case "conflict":
        reportVersionConflict(saveFailure(outcome.error), "save");
        break;
      case "failed":
        notifySaveFailed(outcome.error);
        break;
      default:
        outcome satisfies never;
        panic(`Unhandled save outcome: ${String(outcome)}`);
    }
    if (isLatest) {
      setSaveRequest(outcome.type === "saved" ? "idle" : "failed");
    }
  };

  const scheduleAutosave = useDebouncedCallback(() => {
    detached(runAutosave(), "playbook-editor.autosave");
  }, AUTOSAVE_DELAY_MS);

  const scheduleAutosaveFromEdit = () => {
    setSaveRequest((current) => (current === "failed" ? "idle" : current));
    scheduleAutosave();
  };

  usePlaybookDetailSaveSubscription({
    queryClient,
    queryKey: autosaveQueryKey,
    onSaved: scheduleAutosave,
  });

  /**
   * Saves the draft as the pane unmounts, after any save still in flight.
   * The status line is gone by then, so a failure is a toast.
   */
  const flushOnLeave = async (canSaveDraft: boolean) => {
    const request = await queueFinalDraft({ draft, isDirty, canSaveDraft });
    if (request === null) {
      return null;
    }
    const { outcome } = request;
    setSaveRequest(outcome.type === "saved" ? "idle" : "failed");
    if (outcome.type !== "saved") {
      notifySaveFailed(outcome.error);
    }
    return outcome;
  };

  const readServer = async () =>
    await readEditorServer({
      queryClient,
      organizationId,
      playbookId,
      onReadError: (error) => {
        // Read only after a refused or failed save, which has its own notice.
        if (isUnconfirmedWriteError(error)) {
          return;
        }
        notifyUserError(error, t("common.unexpectedError"), {
          description: userErrorFromThrown(error, t("common.unexpectedError")),
        });
      },
    });
  const { leavePane, recordSave, recordFailure } = usePlaybookPaneLifecycle({
    host,
    playbookId,
    state: {
      draft,
      updatedAt,
      baseline,
      status,
      approvedAt,
      openIds,
      detailsOpen,
      revealedIds,
      unacknowledgedDrafts,
    },
    isDirty,
    pendingSaveCount,
    saveFailed: saveRequest === "failed",
    autosaves,
    canSave,
    nameMissing,
    invalidCount: invalidIds.length,
    isDeleting: () => deletionRef.current !== "idle",
    wasDeleted: () => deletionRef.current === "deleted",
    readScrollTop: () => scrollTopRef.current,
    flush: flushOnLeave,
    readServer,
  });

  useMountEffect(() => {
    if (scrollRef.current !== null && initial.scrollTop > 0) {
      scrollRef.current.scrollTop = initial.scrollTop;
    }
    if (host.type === "pane" && isDirty && autosaves) {
      scheduleAutosave();
    }
    return () => {
      scheduleAutosave.cancel();
      for (const toastId of undoToastIdsRef.current) {
        stellaToast.close(toastId);
      }
      leavePane();
    };
  });

  const currentDraft = useLatestCallback(() => draft);
  const saveAndLeave = async (shown?: PlaybookSnapshot) => {
    const saved = await handleSave(shown);
    if (
      saved &&
      host.type === "page" &&
      isSameDraftReference(draft, currentDraft())
    ) {
      settledExitRef.current = true;
      host.onSaved();
    }
  };

  const handleDelete = async () => {
    if (playbookId === null) {
      return;
    }
    setPendingMutation("deleting");
    deletionRef.current = "in-flight";
    const response = await api
      .playbooks({ playbookId: toSafeId<"playbookDefinition">(playbookId) })
      .delete();
    setPendingMutation(null);

    if (response.error) {
      deletionRef.current = "idle";
      notifyUserError(
        toAPIError(response.error),
        t("knowledge.playbooks.deleteFailed"),
        {
          description: userErrorMessage(
            response.error,
            t("common.unexpectedError"),
          ),
        },
      );
      return;
    }

    deletionRef.current = "deleted";
    stellaToast.add({
      type: "success",
      title: t("knowledge.playbooks.deleted"),
    });
    setDeleteOpen(false);
    detached(
      queryClient.invalidateQueries({
        queryKey: knowledgeKeys.playbooks.all(organizationId),
      }),
      "playbook-editor.invalidate",
    );
    if (host.type === "page") {
      settledExitRef.current = true;
      host.onSaved();
    } else {
      clearPlaybookPaneDraft({ tabId: host.tabId, playbookId });
      host.onClose();
    }
  };

  const approveMutation = useMutation({
    mutationFn: async ({
      id,
      expectedUpdatedAt,
    }: {
      id: string;
      expectedUpdatedAt: string;
    }) => {
      const response = await api
        .playbooks({ playbookId: toSafeId<"playbookDefinition">(id) })
        .approve.post({ expectedUpdatedAt });
      return unwrapApiResponse(response);
    },
    onSuccess: (data) => {
      setStatus("approved");
      setApprovedAt(data.approvedAt);
      // The approval's own `updatedAt`, not `approvedAt` standing in for it:
      // the two happen to coincide today, and a client that leans on that
      // breaks the moment the handler stops writing them together.
      setPersisted((current) => ({ ...current, updatedAt: data.updatedAt }));
      detached(
        queryClient.invalidateQueries({
          queryKey: knowledgeKeys.playbooks.all(organizationId),
        }),
        "playbook-editor.invalidate",
      );
      stellaToast.add({
        type: "success",
        title: t("knowledge.playbooks.approval.approvedToast"),
      });
    },
    onError: (error) => {
      const failure = {
        title: t("knowledge.playbooks.approval.approveFailed"),
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      };
      if (isThrownVersionConflict(error)) {
        reportVersionConflict(failure, "approval");
        return;
      }
      notifyUserError(error, failure.title, {
        description: failure.description,
      });
    },
  });

  const handleApprove = () => {
    // `isDirty` is also what disables the button; re-checked here because a
    // disabled button carrying a tooltip stays interactive to the browser.
    if (playbookId === null || updatedAt === null || isDirty) {
      return;
    }
    approveMutation.mutate({ id: playbookId, expectedUpdatedAt: updatedAt });
  };

  const toolbar = (
    <PlaybookEditorToolbar
      headerRef={headerRef}
      actionsRef={actionsRef}
      basics={tourAnchors.basics}
      onRename={
        canSave
          ? () => {
              nameInputRef.current?.focus();
              nameInputRef.current?.select();
            }
          : undefined
      }
      title={
        <PlaybookTitle
          existing={isEdit}
          name={name}
          nameId={nameId}
          nameInputRef={nameInputRef}
          attemptedSave={attemptedSave}
          onNameChange={(value) => {
            setName(value);
            scheduleAutosaveFromEdit();
          }}
        />
      }
      details={
        <PlaybookDetailsToggle
          documentTypes={documentTypes}
          documentTypeKey={documentTypeKey}
          detailsOpen={detailsOpen}
          onToggle={() => {
            if (!detailsOpen && host.type === "pane" && scrollRef.current) {
              scrollRef.current.scrollTop = 0;
              scrollTopRef.current = 0;
            }
            setDetailsOpen(!detailsOpen);
          }}
        />
      }
      approvedAt={approvedAt}
      approving={approveMutation.isPending}
      busy={saving}
      busyReason={saveDisabledReason}
      canApprove={canApprove}
      canDelete={canDelete}
      onCheck={checkOf(host, name)}
      deleteOpen={deleteOpen}
      isDirty={isDirty}
      isEdit={isEdit}
      onApprove={handleApprove}
      onDelete={() => {
        detached(handleDelete(), "playbook-editor.delete");
      }}
      onDeleteOpenChange={setDeleteOpen}
      onOpenVersionHistory={() => setVersionHistoryOpen(true)}
      save={
        autosaves
          ? {
              type: "autosave",
              status: resolvePaneSaveStatus({
                isDirty,
                request: saveRequest,
                nameMissing,
                invalidPositions: invalidIds.length,
              }),
              onRetry: () => {
                detached(
                  runAutosave("retry"),
                  "playbook-editor.autosave-retry",
                );
              },
              onShowProblems: showProblems,
            }
          : {
              type: "button",
              disabled: !canSave || !isDirty || saving || choice !== null,
              disabledReason:
                choice === null
                  ? saveDisabledReason
                  : t("clauses.playbookConflictTitle"),
              loading: saving,
              onSave: () => {
                detached(saveAndLeave(), "playbook-editor.save");
              },
            }
      }
      status={status}
    />
  );
  const editor = (
    <div className="@container flex min-h-0 flex-1 flex-col pointer-coarse:[&_button:has(>svg:only-child)]:min-w-11 pointer-coarse:[&_button:not([role=switch])]:min-h-11">
      {host.type === "pane" && (
        <div className="mx-auto w-full max-w-5xl shrink-0 px-4 py-2 @lg:px-6">
          {toolbar}
        </div>
      )}
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        style={{
          scrollPaddingTop: pinnedHeight,
          "--playbook-pinned": `${pinnedHeight}px`,
        }}
        onScroll={(event) => {
          scrollTopRef.current = event.currentTarget.scrollTop;
        }}
        ref={scrollRef}
      >
        <div className="mx-auto w-full max-w-5xl p-4 @lg:p-6">
          {host.type === "page" && toolbar}
          <div className="space-y-6">
            {/* Once the fresher copy has loaded, a form without edits has already
              followed it; the notice stays only over unsaved edits. */}
            <PlaybookConflictNotice
              readFailure={readFailure}
              choice={choice}
              mine={draft}
              documentTypes={documentTypes}
              busy={saving}
              staleDetail={staleDetail}
              behind={serverFollow === "behind"}
              isDirty={isDirty}
              onReload={onReload}
              onKeep={(shown) => {
                detached(saveAndLeave(shown), "playbook-editor.keep-mine");
              }}
              onTake={takeChoice}
              canSave={canSave}
              onRetry={retryChoice}
              persistedIds={baseline.persistedIds}
            />

            {isEdit &&
              canApprove &&
              status === "draft" &&
              positionSources !== undefined &&
              hasResolvedPositionSources(positions, positionSources) && (
                <p className="text-muted-foreground text-end text-xs text-pretty">
                  {t("knowledge.playbooks.approval.sourcesNotice")}
                </p>
              )}

            <div hidden={!detailsOpen} className="space-y-2">
              <div className="space-y-3">
                <div className="grid gap-1.5">
                  <Label htmlFor={descriptionId}>
                    {t("common.description")}
                  </Label>
                  <Textarea
                    className="min-h-[60px]"
                    id={descriptionId}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      scheduleAutosaveFromEdit();
                    }}
                    placeholder={t(
                      "knowledge.playbooks.descriptionPlaceholder",
                    )}
                    value={description}
                  />
                </div>

                <QueryViewFeedback view={documentTypesDataView} />
                {documentTypes.length > 0 && (
                  <div className="grid gap-1.5">
                    <Label htmlFor={documentTypeId}>{t("common.type")}</Label>
                    <Select
                      onValueChange={(next) => {
                        scheduleAutosaveFromEdit();
                        setDocumentTypeKey(
                          next === null || next === SCOPE_ALL_VALUE
                            ? null
                            : next,
                        );
                      }}
                      value={documentTypeKey ?? SCOPE_ALL_VALUE}
                    >
                      <SelectTrigger id={documentTypeId}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value={SCOPE_ALL_VALUE}>
                          {t("common.all")}
                        </SelectItem>
                        {documentTypes.map((documentType) => (
                          <SelectItem
                            key={documentType.key}
                            value={documentType.key}
                          >
                            {documentType.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Link
                      className="text-muted-foreground hover:text-foreground text-xs"
                      to="/settings/organization/document-types"
                    >
                      {t("knowledge.playbooks.manageTypes")}
                    </Link>
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="mt-4 flex items-start gap-8">
            <div className="min-w-0 flex-1 space-y-2">
              <ListGroupHeader className="-mx-1 justify-between">
                <div className="flex items-center gap-2">
                  <div className="shrink-0 @3xl:hidden">
                    <Button
                      size="inline"
                      variant="muted"
                      className="w-fit shrink-0"
                      onClick={() => setOutlineOpen(true)}
                    >
                      <ListIcon className="size-4" />
                      <span>
                        {t("knowledge.playbooks.starters.positionCount", {
                          count: positions.length,
                        })}
                      </span>
                    </Button>
                    <Sheet open={outlineOpen} onOpenChange={setOutlineOpen}>
                      <SheetPopup
                        initialFocus={outlineTitle}
                        aria-labelledby={outlineTitleId}
                        side="inline-end"
                        closeLabel={t("common.close")}
                      >
                        <SheetHeader>
                          <Heading
                            level={2}
                            variant="section"
                            id={outlineTitleId}
                            ref={outlineTitle}
                            tabIndex={-1}
                          >
                            {t("knowledge.playbooks.outline")}
                          </Heading>
                        </SheetHeader>
                        <SheetPanel>
                          <OutlineRail
                            compact
                            canReorder={canSave}
                            onJump={(id) => {
                              setOutlineOpen(false);
                              jumpToPosition(id);
                            }}
                            positions={positions}
                            onMove={movePosition}
                            openIds={openIds}
                          />
                        </SheetPanel>
                      </SheetPopup>
                    </Sheet>
                  </div>
                  <Heading
                    level={2}
                    variant="label"
                    className="hidden @3xl:block"
                  >
                    {t("knowledge.playbooks.starters.positionCount", {
                      count: positions.length,
                    })}
                  </Heading>
                </div>
                <AddPositionMenu
                  onAdd={addPosition}
                  tourAttributes={tourAnchors.addPosition}
                />
              </ListGroupHeader>
              {positions.length > 0 && (
                <ul className="grid grid-cols-[minmax(0,1fr)_fit-content(32%)_auto] gap-x-1 divide-y border-y @lg:gap-x-2">
                  {positions.map((position, index) => (
                    <PositionEditor
                      canReorder={canSave}
                      decision={positionDecisions?.get(position.sourceId)}
                      errors={errorsById.get(position.sourceId) ?? {}}
                      index={index}
                      key={position.sourceId}
                      onChange={(next) =>
                        updatePosition(position.sourceId, next)
                      }
                      onConvertMode={() => convertMode(position.sourceId)}
                      onFocusLeave={() =>
                        revealErrorsOnLeave(position.sourceId)
                      }
                      onDuplicate={() => duplicateAt(position.sourceId)}
                      onOpenChange={(open) => setOpen(position.sourceId, open)}
                      onRemove={() => removePosition(position.sourceId)}
                      open={openIds.has(position.sourceId)}
                      organizationId={organizationId}
                      passageTexts={passageTexts}
                      position={position}
                      showErrors={
                        attemptedSave || revealedIds.has(position.sourceId)
                      }
                      sources={
                        positionSources === undefined
                          ? []
                          : resolvePositionSources(position, positionSources)
                      }
                      total={positions.length}
                    />
                  ))}
                </ul>
              )}
            </div>

            {positions.length > 0 && (
              <OutlineRail
                canReorder={canSave}
                onJump={jumpToPosition}
                positions={positions}
                onMove={movePosition}
                openIds={openIds}
              />
            )}
          </div>
        </div>
      </div>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) {
            setConvertConfirmId(null);
          }
        }}
        open={convertConfirmId !== null}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("knowledge.playbooks.convertToExtractTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("knowledge.playbooks.convertToExtractDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <AlertDialogClose
                  render={
                    <Button
                      onClick={confirmConvertToExtract}
                      variant="destructive"
                    />
                  }
                >
                  {t("knowledge.playbooks.extractOnlyBadge")}
                </AlertDialogClose>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {playbookId !== null && (
        <PlaybookVersionHistorySheet
          onOpenChange={setVersionHistoryOpen}
          onRestored={() => onReload?.()}
          open={versionHistoryOpen}
          organizationId={organizationId}
          playbookId={playbookId}
        />
      )}

      <LeaveConfirmDialog
        blocker={navigationBlocker}
        discardLabel={t("knowledge.playbooks.discardChanges")}
        save={handleSave}
        saveFailedTitle={t("knowledge.playbooks.saveFailed")}
      />
    </div>
  );
  return (
    <CreationFields
      isEdit={isEdit}
      pending={saving}
      failed={saveRequest === "failed"}
    >
      {editor}
    </CreationFields>
  );
};

// ── Add-position menu (graded vs extract) ─────────────

const AddPositionMenu = ({
  onAdd,
  tourAttributes,
}: {
  onAdd: (mode: "graded" | "extract") => void;
  tourAttributes: TourAttributes;
}) => {
  const t = useTranslations();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="sm"
            type="button"
            variant="outline"
            {...tourAttributes}
          />
        }
      >
        <PlusIcon />
        {t("knowledge.playbooks.addPosition")}
        <ChevronDownIcon className="opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => onAdd("graded")}>
          <div className="flex flex-col">
            <span className="text-sm font-medium">
              {t("knowledge.playbooks.addGradedPosition")}
            </span>
            <span className="text-muted-foreground text-xs">
              {t("knowledge.playbooks.addGradedPositionHint")}
            </span>
          </div>
        </MenuItem>
        <MenuItem onClick={() => onAdd("extract")}>
          <div className="flex flex-col">
            <span className="text-sm font-medium">
              {t("knowledge.playbooks.extractOnlyBadge")}
            </span>
            <span className="text-muted-foreground text-xs">
              {t("knowledge.playbooks.addExtractPositionHint")}
            </span>
          </div>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};

// ── Sticky outline rail ───────────────────────────────

const OutlineRail = ({
  compact = false,
  canReorder,
  positions,
  onJump,
  onMove,
  openIds,
}: {
  canReorder: boolean;
  positions: readonly Position[];
  onJump: (id: string) => void;
  onMove: (from: number, to: number) => void;
  compact?: boolean;
  openIds: ReadonlySet<string>;
}) => {
  const t = useTranslations();
  return (
    <nav
      aria-label={t("knowledge.playbooks.outline")}
      className={cn(
        compact
          ? "[&_button]:min-h-11 [&_button]:min-w-11"
          : "sticky top-[calc(var(--playbook-pinned)+1.5rem)] hidden h-fit w-64 shrink-0 @3xl:block",
      )}
    >
      <Heading
        level={2}
        variant="note"
        tone="muted"
        hidden={compact}
        className="mb-2 px-2"
      >
        {t("knowledge.playbooks.outline")}
      </Heading>
      <ReorderList
        disabled={!canReorder}
        disabledReason={t("errors.api.forbidden")}
        itemIds={positions.map((p) => p.sourceId)}
        onMove={onMove}
        moveUpLabel={t("common.moveUp")}
        moveDownLabel={t("common.moveDown")}
      >
        <ol className="space-y-1">
          {positions.map((position, index) => (
            <OutlinePosition
              key={position.sourceId}
              position={position}
              index={index}
              count={positions.length}
              expanded={openIds.has(position.sourceId)}
              onJump={onJump}
            />
          ))}
        </ol>
      </ReorderList>
    </nav>
  );
};

const OutlinePosition = ({
  position,
  index,
  count,
  expanded,
  onJump,
}: {
  position: Position;
  index: number;
  count: number;
  expanded: boolean;
  onJump: (id: string) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const rowRef = useRef<HTMLLIElement>(null);
  const name =
    position.issue.trim() || t("knowledge.playbooks.untitledPosition");
  const rank = format.number(index + 1);
  return (
    <li
      ref={rowRef}
      className={cn(
        "flex items-center gap-1 rounded-md pe-2",
        expanded && "bg-muted",
      )}
    >
      <ReorderHandle
        itemId={position.sourceId}
        rowRef={rowRef}
        label={`${t("knowledge.playbooks.reorderPosition")} ${name}`}
        positionLabel={t("common.dragAndDrop.movedToPosition", {
          itemName: name,
          position: rank,
          total: format.number(count),
        })}
      />
      <Button
        variant="plain"
        aria-current={expanded ? "location" : undefined}
        onClick={() => onJump(position.sourceId)}
        className="min-w-0 flex-1"
      >
        <span className="text-desc flex min-w-0 items-baseline gap-2 py-2 text-start">
          <span className="text-muted-foreground w-4 shrink-0 text-end tabular-nums">
            {rank}
          </span>
          <bdi
            className={cn(
              "min-w-0 flex-1 wrap-anywhere",
              expanded ? "font-medium" : "text-muted-foreground",
            )}
          >
            {name}
          </bdi>
          {!position.enabled && (
            <span className="sr-only">{t("knowledge.mcp.off")}</span>
          )}
        </span>
      </Button>{" "}
    </li>
  );
};
