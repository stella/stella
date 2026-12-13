import { useId, useState } from "react";

import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_IMPORT_MAX_ITEMS,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointFileLinkMode,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { formatFileSize } from "@stll/ui/file-size";
import { Label } from "@stll/ui/label";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemStatus,
  ListItemTitle,
  type StatusTone,
} from "@stll/ui/list";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { apiCodeMessage, unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import { formatRelativeTime } from "@/lib/relative-time";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";

import { SharepointMatterReaders } from "./sharepoint-access-warning-dialog";
import { isSharepointAccessWarningRefusal } from "./sharepoint-access-warning.logic";
import {
  SHAREPOINT_ACCESS,
  SHAREPOINT_CONNECTION_STATE,
  SHAREPOINT_FILE_GRANT,
  sharepointConnectionState,
} from "./sharepoint-access.logic";
import {
  browseRefusal,
  ConnectAction,
  PanelLoader,
  PanelMessage,
  SharepointBreadcrumb,
  SharepointLocationList,
} from "./sharepoint-browser";
import { useSharepointAccess, useSharepointViewer } from "./sharepoint-hooks";
import {
  deferredSharepointFiles,
  isSharepointFileSelected,
  SHAREPOINT_PICKER_START,
  type SharepointImportOutcome,
  type SharepointImportSummary,
  sharepointItemAction,
  type SharepointPickerLocation,
  type SharepointSelectedFile,
  summarizeSharepointImport,
  toggleSharepointFile,
} from "./sharepoint-picker.logic";
import {
  sharepointAccessOptions,
  type SharepointChildItem,
} from "./sharepoint-queries";

/**
 * One import request stops starting files once its time budget is spent and
 * defers the rest, so it lasts at most that budget plus the file in flight.
 * This covers both, above the client's 30-second default.
 */
const SHAREPOINT_IMPORT_TIMEOUT_MS = 90_000;

type SharepointImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  /** The matter folder new documents land in; `null` is the matter's top level. */
  parentId: string | null;
};

/**
 * Picks up to {@link SHAREPOINT_IMPORT_MAX_ITEMS} files from SharePoint or
 * OneDrive and copies them into the matter folder that is open.
 */
export const SharepointImportDialog = ({
  open,
  onOpenChange,
  workspaceId,
  parentId,
}: SharepointImportDialogProps) => {
  // A running import keeps the dialog open: closing it would unmount the
  // picker while files are still being written and lose their outcomes.
  const importing =
    useIsMutating({ mutationKey: sharepointImportMutationKey(workspaceId) }) >
    0;
  const requestOpenChange = (next: boolean) => {
    if (!next && importing) {
      return;
    }
    onOpenChange(next);
  };
  return (
    <Dialog onOpenChange={requestOpenChange} open={open}>
      {/* Mount only while open so each open starts at the site list. */}
      {open ? (
        <SharepointImportDialogBody
          onClose={() => onOpenChange(false)}
          parentId={parentId}
          workspaceId={workspaceId}
        />
      ) : null}
    </Dialog>
  );
};

const sharepointImportMutationKey = (workspaceId: string) =>
  ["sharepoint", "import", workspaceId] as const;

const SharepointImportDialogBody = ({
  onClose,
  workspaceId,
  parentId,
}: {
  onClose: () => void;
  workspaceId: string;
  parentId: string | null;
}) => {
  const t = useTranslations();
  const access = useSharepointAccess();
  const [summary, setSummary] = useState<SharepointImportSummary | null>(null);

  // Failures and unconfirmed files are told apart: a failed file was refused,
  // an unconfirmed one may still have been stored and is worth importing again.
  const importSummaryText = ({
    failed,
    unconfirmed,
    outcomes,
  }: SharepointImportSummary) =>
    [
      failed > 0
        ? t("sharepoint.import.partial", { failed, total: outcomes.length })
        : null,
      unconfirmed > 0
        ? t("sharepoint.import.unconfirmedCount", { count: unconfirmed })
        : null,
    ]
      .filter((sentence) => sentence !== null)
      .join(" ");

  const body = (() => {
    if (summary !== null) {
      return <ImportResults onClose={onClose} summary={summary} />;
    }
    if (access.type === "error") {
      return (
        <PanelMessage>
          <QueryViewFeedback view={access} />
        </PanelMessage>
      );
    }
    if (access.type !== "items") {
      return <PanelLoader />;
    }
    if (access.items.type !== SHAREPOINT_ACCESS.enabled) {
      // The entry point is hidden in this state; an admin turned it off while
      // the dialog was open.
      return (
        <PanelMessage>
          <p className="text-sm text-pretty">{t("sharepoint.askAdmin")}</p>
        </PanelMessage>
      );
    }
    const state = sharepointConnectionState(access.items.connection);
    switch (state) {
      case SHAREPOINT_CONNECTION_STATE.notConnected:
        return (
          <PanelMessage>
            <ConnectAction
              capabilities={SHAREPOINT_FILE_GRANT.read}
              refusal={{ type: "not-connected" }}
            />
          </PanelMessage>
        );
      case SHAREPOINT_CONNECTION_STATE.reconnectRequired:
        return (
          <PanelMessage>
            <ConnectAction
              capabilities={SHAREPOINT_FILE_GRANT.read}
              refusal={{ type: "reconnect-required" }}
            />
          </PanelMessage>
        );
      case SHAREPOINT_CONNECTION_STATE.connected:
        return (
          <SharepointBrowser
            onImported={(next) => {
              if (next.failed === 0 && next.unconfirmed === 0) {
                stellaToast.add({
                  title: t("sharepoint.import.done"),
                  ...(next.unchanged > 0 && {
                    description: t("sharepoint.import.alreadyCurrent", {
                      count: next.unchanged,
                    }),
                  }),
                  type: "success",
                });
                onClose();
              } else {
                setSummary(next);
              }
            }}
            parentId={parentId}
            sync={access.items.sync}
            workspaceId={workspaceId}
          />
        );
      default:
        state satisfies never;
        return panic("Unknown SharePoint connection state");
    }
  })();

  return (
    <DialogPopup size="lg">
      <DialogHeader>
        <DialogTitle>{t("sharepoint.picker.title")}</DialogTitle>
        <DialogDescription>
          {summary === null
            ? t("sharepoint.picker.description", {
                max: SHAREPOINT_IMPORT_MAX_ITEMS,
              })
            : importSummaryText(summary)}
        </DialogDescription>
      </DialogHeader>
      {body}
    </DialogPopup>
  );
};

/** One import request: the API stores what fits its time budget and defers the rest. */
const postImportRound = async ({
  workspaceId,
  parentId,
  files,
  mode,
  confirmAccessWarning,
}: {
  workspaceId: string;
  parentId: string | null;
  files: readonly SharepointSelectedFile[];
  mode: SharepointFileLinkMode;
  /** The member confirmed who will be able to read the files. */
  confirmAccessWarning: boolean;
}) => {
  const { results } = await invokeAppOnlyWrite(
    "sharepoint.imports.create",
    async () =>
      unwrapApiResponse(
        await api.sharepoint.imports({ workspaceId }).post(
          {
            items: files.map(({ driveId, itemId }) => ({ driveId, itemId })),
            parentId,
            mode,
            ...(confirmAccessWarning ? { confirmAccessWarning: true } : {}),
          },
          { fetch: { timeoutMs: SHAREPOINT_IMPORT_TIMEOUT_MS } },
        ),
      ),
  );
  return results;
};

type ImportRoundResult = Awaited<ReturnType<typeof postImportRound>>[number];

/**
 * Every answer the rounds returned, and the failure that stopped a later
 * round (`null` when the rounds ran to the end). Files the answers do not
 * settle are reported as unconfirmed.
 */
type ImportRun = {
  results: readonly ImportRoundResult[];
  interruption: Error | null;
};

type ImportRoundsInput = {
  workspaceId: string;
  parentId: string | null;
  mode: SharepointFileLinkMode;
  confirmAccessWarning: boolean;
  /** Every picked file, in pick order. */
  files: readonly SharepointSelectedFile[];
  /** The files the last round sent. */
  sent: readonly SharepointSelectedFile[];
  /** Every result the rounds so far returned. */
  results: readonly ImportRoundResult[];
  onProgress: (settled: number) => void;
};

/**
 * Re-sends the deferred files until none is left. Each round sends only the
 * files the one before deferred, so it needs that answer first. A round that
 * settles nothing ends the run, so a stuck budget cannot repeat forever. A
 * round that fails ends it too, keeping what the earlier rounds stored.
 */
const continueImport = async ({
  sent,
  results,
  ...input
}: ImportRoundsInput): Promise<ImportRun> => {
  const deferred = deferredSharepointFiles(input.files, results);
  if (deferred.length === 0 || deferred.length >= sent.length) {
    return { results, interruption: null };
  }
  input.onProgress(input.files.length - deferred.length);
  const round = await Result.tryPromise({
    try: async () =>
      await postImportRound({
        workspaceId: input.workspaceId,
        parentId: input.parentId,
        mode: input.mode,
        confirmAccessWarning: input.confirmAccessWarning,
        files: deferred,
      }),
    catch: (cause) =>
      cause instanceof Error
        ? cause
        : new ClientOperationError({
            action: "sharepoint-import-round",
            message: "A SharePoint import round failed",
            cause,
          }),
  });
  if (Result.isError(round)) {
    return { results, interruption: round.error };
  }
  return await continueImport({
    ...input,
    sent: deferred,
    results: [...results, ...round.value],
  });
};

type ImportRequest = {
  files: readonly SharepointSelectedFile[];
  confirmAccessWarning: boolean;
};

type AccessWarningState =
  | { type: "closed" }
  | { type: "confirming"; files: readonly SharepointSelectedFile[] };

const SharepointBrowser = ({
  workspaceId,
  parentId,
  sync,
  onImported,
}: {
  workspaceId: string;
  parentId: string | null;
  sync: SharepointSyncAvailability;
  onImported: (summary: SharepointImportSummary) => void;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const viewer = useSharepointViewer();
  const [location, setLocation] = useState<SharepointPickerLocation>(
    SHAREPOINT_PICKER_START,
  );
  const [selection, setSelection] = useState<readonly SharepointSelectedFile[]>(
    [],
  );
  const [mode, setMode] = useState<SharepointFileLinkMode>(
    SHAREPOINT_FILE_LINK_MODE.snapshot,
  );
  const full = selection.length >= SHAREPOINT_IMPORT_MAX_ITEMS;

  // How many picked files have settled while an import runs in rounds.
  const [settledCount, setSettledCount] = useState(0);

  const reportFailure = async (error: Error) => {
    notifyUserError(error, t("errors.actionFailed"));
    // A failed or timed-out request may still have stored some files before
    // it ended, so the matter's documents are read again either way.
    await queryClient.invalidateQueries({
      queryKey: entitiesKeys.all(workspaceId),
    });
    // A lost grant shows the connect prompt in place of the picker.
    const refusal = browseRefusal(error).type;
    if (refusal === "not-connected" || refusal === "reconnect-required") {
      await queryClient.invalidateQueries({
        queryKey: sharepointAccessOptions(viewer).queryKey,
      });
    }
  };

  const effectiveMode =
    sync === SHAREPOINT_SYNC_AVAILABILITY.available
      ? mode
      : SHAREPOINT_FILE_LINK_MODE.snapshot;

  // The files waiting for the member to confirm who will read them.
  const [accessWarning, setAccessWarning] = useState<AccessWarningState>({
    type: "closed",
  });
  const accessWarningTitleId = useId();

  const importFiles = useMutation({
    mutationKey: sharepointImportMutationKey(workspaceId),
    mutationFn: async ({ files, confirmAccessWarning }: ImportRequest) => {
      setSettledCount(0);
      const runMode = effectiveMode;
      // The first round's failure is the import's failure; later rounds keep
      // what the earlier ones stored.
      const first = await postImportRound({
        workspaceId,
        parentId,
        files,
        mode: runMode,
        confirmAccessWarning,
      });
      return await continueImport({
        workspaceId,
        parentId,
        mode: runMode,
        confirmAccessWarning,
        files,
        sent: files,
        results: first,
        onProgress: setSettledCount,
      });
    },
    onSuccess: async ({ results, interruption }, { files }) => {
      const summary = summarizeSharepointImport(files, results);
      if (interruption !== null) {
        await reportFailure(interruption);
      } else {
        // Even an unchanged file may have switched how it is kept up to date,
        // and a document's link is read with the document.
        await queryClient.invalidateQueries({
          queryKey: entitiesKeys.all(workspaceId),
        });
      }
      onImported(summary);
    },
    onError: async (error, { files, confirmAccessWarning }) => {
      // The organization asks who will read the files: nothing was
      // imported, so the member confirms and the same files go again.
      if (!confirmAccessWarning && isSharepointAccessWarningRefusal(error)) {
        setAccessWarning({ type: "confirming", files });
        return;
      }
      await reportFailure(error);
    },
  });

  const footerStatus = () => {
    if (importFiles.isPending) {
      // Deferred files are still in progress, not failures: the next round
      // sends them again.
      return t("sharepoint.import.progress", {
        done: settledCount,
        total: selection.length,
      });
    }
    return full
      ? t("sharepoint.picker.selectionLimit", {
          max: SHAREPOINT_IMPORT_MAX_ITEMS,
        })
      : t("sharepoint.picker.selectedCount", { count: selection.length });
  };

  const toggle = (file: SharepointSelectedFile) => {
    const change = toggleSharepointFile(selection, file);
    if (change.type === "changed") {
      setSelection(change.selection);
    }
  };

  // Asked in place of the picker: a second modal over this one would fight
  // it for focus.
  if (accessWarning.type === "confirming") {
    const { files } = accessWarning;
    return (
      <>
        <DialogFormState dirty />
        <DialogPanel className="flex min-h-80 flex-col gap-3">
          <section
            aria-labelledby={accessWarningTitleId}
            className="flex flex-col gap-2 text-sm"
          >
            <h3 className="font-medium" id={accessWarningTitleId}>
              {t("sharepoint.accessWarning.title")}
            </h3>
            <p className="text-pretty">
              {t("sharepoint.accessWarning.description")}
            </p>
            <SharepointMatterReaders workspaceId={workspaceId} />
          </section>
        </DialogPanel>
        <DialogFooter>
          <Button
            onClick={() => {
              setAccessWarning({ type: "closed" });
            }}
            variant="ghost"
          >
            {t("common.back")}
          </Button>
          <Button
            onClick={() => {
              setAccessWarning({ type: "closed" });
              importFiles.mutate({ files, confirmAccessWarning: true });
            }}
          >
            {t("common.import")}
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      {/* Picked files and the keep-up-to-date choice are lost on close. */}
      <DialogFormState
        dirty={
          selection.length > 0 ||
          effectiveMode !== SHAREPOINT_FILE_LINK_MODE.snapshot
        }
      />
      <DialogPanel className="flex min-h-80 flex-col gap-3">
        <SharepointBreadcrumb location={location} onNavigate={setLocation} />
        <SharepointLocationList
          location={location}
          onNavigate={setLocation}
          renderItem={(item) => (
            <ImportableItemRow
              full={full}
              item={item}
              locked={importFiles.isPending}
              onToggle={toggle}
              selection={selection}
            />
          )}
        />
        {sync === SHAREPOINT_SYNC_AVAILABILITY.available && (
          <div className="flex flex-col gap-1 border-t pt-3">
            <Label variant="choice">
              <Checkbox
                checked={mode === SHAREPOINT_FILE_LINK_MODE.synced}
                disabled={importFiles.isPending}
                onCheckedChange={(checked) =>
                  setMode(
                    checked
                      ? SHAREPOINT_FILE_LINK_MODE.synced
                      : SHAREPOINT_FILE_LINK_MODE.snapshot,
                  )
                }
              />
              {t("sharepoint.sync.keepUpToDate")}
            </Label>
            <p className="text-muted-foreground text-xs text-pretty">
              {t("sharepoint.sync.consent")}
            </p>
          </div>
        )}
      </DialogPanel>
      <DialogFooter className="items-center">
        <p
          aria-live="polite"
          className="text-muted-foreground me-auto text-xs tabular-nums"
        >
          {footerStatus()}
        </p>
        <DialogClose
          disabled={importFiles.isPending}
          render={<Button variant="ghost" />}
        >
          {t("common.cancel")}
        </DialogClose>
        <Button
          disabled={selection.length === 0}
          disabledReason={t("common.selectAtLeastOneFile")}
          loading={importFiles.isPending}
          onClick={() =>
            importFiles.mutate({
              files: selection,
              confirmAccessWarning: false,
            })
          }
        >
          {t("common.import")}
        </Button>
      </DialogFooter>
    </>
  );
};

/** A file to tick for import, or an item that cannot be imported. */
const ImportableItemRow = ({
  item,
  selection,
  full,
  locked,
  onToggle,
}: {
  item: SharepointChildItem;
  selection: readonly SharepointSelectedFile[];
  full: boolean;
  /** The selection is being imported and cannot change. */
  locked: boolean;
  onToggle: (file: SharepointSelectedFile) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const action = sharepointItemAction(item.kind);
  switch (action) {
    case "select": {
      const file = {
        driveId: item.driveId,
        itemId: item.id,
        name: item.name,
      };
      const checked = isSharepointFileSelected(selection, file);
      const details = [
        item.lastModifiedAt === null
          ? null
          : formatRelativeTime(item.lastModifiedAt),
        item.size === null ? null : formatFileSize(item.size, format),
      ].filter((part) => part !== null);
      return (
        <ListItem>
          <Checkbox
            aria-label={item.name}
            checked={checked}
            disabled={locked || (!checked && full)}
            onCheckedChange={() => onToggle(file)}
          />
          <ListItemMedia>
            <EntityKindIcon
              fileName={item.name}
              kind="document"
              mimeType={item.mimeType}
            />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>
              <bdi>{item.name}</bdi>
            </ListItemTitle>
            {details.length > 0 && (
              <ListItemDescription>{details.join(" · ")}</ListItemDescription>
            )}
          </ListItemContent>
        </ListItem>
      );
    }
    case "none":
      return (
        <ListItem aria-disabled="true">
          <ListItemMedia>
            <EntityKindIcon fileName={item.name} kind="document" />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>
              <bdi>{item.name}</bdi>
            </ListItemTitle>
            <ListItemDescription>
              {t("sharepoint.picker.notImportable")}
            </ListItemDescription>
          </ListItemContent>
        </ListItem>
      );
    case "open":
      return panic("A folder opens in the browser, not as a row to import");
    default:
      action satisfies never;
      return panic("Unknown SharePoint item action");
  }
};

const OUTCOME_PRESENTATION = {
  created: { tone: "success", label: "sharepoint.import.created" },
  versioned: { tone: "success", label: "sharepoint.import.versioned" },
  unchanged: { tone: "neutral", label: "sharepoint.import.unchanged" },
  failed: { tone: "destructive", label: "common.failed" },
  unconfirmed: { tone: "warning", label: "sharepoint.import.unconfirmed" },
} as const satisfies Record<
  SharepointImportOutcome["status"],
  { tone: StatusTone; label: TranslationKey }
>;

/** Per-file outcomes after an import in which a file failed or is unconfirmed. */
const ImportResults = ({
  summary,
  onClose,
}: {
  summary: SharepointImportSummary;
  onClose: () => void;
}) => {
  const t = useTranslations();
  return (
    <>
      <DialogPanel>
        <List>
          {summary.outcomes.map((outcome) => {
            const presentation = OUTCOME_PRESENTATION[outcome.status];
            return (
              <ListItem key={outcome.key}>
                <ListItemMedia>
                  <EntityKindIcon fileName={outcome.name} kind="document" />
                </ListItemMedia>
                <ListItemContent>
                  <ListItemTitle>
                    <bdi>{outcome.name}</bdi>
                  </ListItemTitle>
                  {outcome.status === "failed" && (
                    <ListItemDescription variant="paragraph">
                      {apiCodeMessage(outcome.code) ??
                        t("sharepoint.import.failedReason")}
                    </ListItemDescription>
                  )}
                  {outcome.status === "unconfirmed" && (
                    <ListItemDescription variant="paragraph">
                      {t("sharepoint.import.unconfirmedReason")}
                    </ListItemDescription>
                  )}
                </ListItemContent>
                <ListItemActions>
                  <ListItemStatus tone={presentation.tone}>
                    {t(presentation.label)}
                  </ListItemStatus>
                </ListItemActions>
              </ListItem>
            );
          })}
        </List>
      </DialogPanel>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.done")}</Button>
      </DialogFooter>
    </>
  );
};
