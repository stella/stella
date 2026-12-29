import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_SYNC_AVAILABILITY,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  type SharepointSyncConflictDecision,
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
import { Label } from "@stll/ui/label";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { countUnresolvedTrackedChanges } from "@/components/versions/unresolved-tracked-changes.logic";
import { SharepointAccessWarningStep } from "@/features/sharepoint/sharepoint-access-warning-dialog";
import { isSharepointAccessWarningRefusal } from "@/features/sharepoint/sharepoint-access-warning.logic";
import {
  SHAREPOINT_ACCESS,
  SHAREPOINT_WRITE_ACCESS,
  sharepointWriteAccess,
} from "@/features/sharepoint/sharepoint-access.logic";
import { useSharepointAccess } from "@/features/sharepoint/sharepoint-hooks";
import {
  SHAREPOINT_LINK_READ,
  sharepointConflictsOptions,
  type SharepointDocumentRef,
  sharepointLinkOptions,
  type SharepointSyncConflict,
} from "@/features/sharepoint/sharepoint-queries";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { entityVersionsOptions } from "@/lib/workspaces/queries/entity-versions";

import {
  SHAREPOINT_EDITOR_NOTICE,
  SHAREPOINT_KEPT_COPY,
  sharepointConflictPrompt,
  sharepointEditorNotice,
  type SharepointKeptCopy,
} from "./sharepoint-conflict-dialog.logic";
import {
  NOT_IN_SHAREPOINT_KEY,
  SHAREPOINT_CURRENT_VERSION,
} from "./sharepoint-link-status.logic";
import {
  postSharepointLink,
  useSharepointSaveSubmit,
} from "./sharepoint-save-dialog";
import { sharepointCopyName } from "./sharepoint-save.logic";
import { SHAREPOINT_WRITE_WAIT } from "./sharepoint-write-run";
import { useSettledCurrentVersion } from "./use-settled-current-version";
import {
  useSharepointWriteWait,
  useUnconfirmedWriteNotice,
} from "./use-sharepoint-write-wait";

/** Who opens the dialog: the editor after a refused push, or a "choose" button. */
export type SharepointConflictPromptState = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** A decision, and for keeping both, where the copy also goes. */
type ConflictChoice =
  | {
      decision:
        | typeof SHAREPOINT_SYNC_CONFLICT_DECISION.compared
        | typeof SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed;
    }
  | {
      decision: typeof SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth;
      copy: SharepointKeptCopy;
    };

type DecisionVariables = SharepointDocumentRef & {
  conflict: SharepointSyncConflict;
  choice: ConflictChoice;
};

/** The document keeping both made from the refused version. */
type KeptDocument = { entityId: string; fileName: string };

/** What keeping both did with SharePoint, as the member is told. */
type KeptCopyReport =
  | { type: "not_requested" }
  | { type: "saved" }
  /** Nothing says whether SharePoint has the copy. */
  | { type: "unanswered" }
  | { type: "failed"; error: Error };

/**
 * What saving the copy came to, including a copy waiting for the member to
 * confirm who will read it.
 */
type KeptCopyOutcome =
  KeptCopyReport | { type: "unconfirmed"; copy: KeptDocument };

const NOT_REQUESTED = {
  type: "not_requested",
} as const satisfies KeptCopyReport;

/**
 * Saves the copy keeping both made as a new file in the SharePoint folder
 * holding the original. The decision stands either way, so a refusal is the
 * outcome, not the mutation's failure.
 */
const saveCopyBesideOriginal = async ({
  workspaceId,
  originalId,
  copy,
  confirmAccessWarning,
  submit,
  stillWaiting,
}: {
  workspaceId: string;
  originalId: string;
  copy: KeptDocument;
  confirmAccessWarning: boolean;
  submit: ReturnType<typeof useSharepointSaveSubmit>;
  stillWaiting: () => boolean;
}): Promise<KeptCopyOutcome> => {
  const saved = await Result.tryPromise({
    try: async () =>
      await postSharepointLink({
        workspaceId,
        entityId: copy.entityId,
        body: {
          destination: {
            type: SHAREPOINT_LINK_DESTINATION.besideLinkedDocument,
            entityId: originalId,
          },
          fileName: sharepointCopyName(copy.fileName),
          ...(confirmAccessWarning ? { confirmAccessWarning: true } : {}),
        },
        submit,
        stillWaiting,
      }),
    catch: (cause) =>
      cause instanceof Error
        ? cause
        : new ClientOperationError({
            action: "sharepoint.conflict.save-copy",
            message: "The kept copy was not saved to SharePoint",
            cause,
          }),
  });
  if (Result.isOk(saved)) {
    switch (saved.value) {
      case SHAREPOINT_WRITE_WAIT.ended:
        return { type: "saved" };
      case SHAREPOINT_WRITE_WAIT.unconfirmed:
        return { type: "unanswered" };
      // The member no longer waits to hear of it.
      case SHAREPOINT_WRITE_WAIT.left:
        return NOT_REQUESTED;
      default:
        saved.value satisfies never;
        return panic("Unhandled SharePoint copy outcome");
    }
  }
  // The organization asks who will read the copy: nothing was saved, so the
  // member confirms and the same copy goes again.
  if (!confirmAccessWarning && isSharepointAccessWarningRefusal(saved.error)) {
    return { type: "unconfirmed", copy };
  }
  return { type: "failed", error: saved.error };
};

/** Tells the member that the copy was made, and whether SharePoint has it. */
const useKeptBothReport = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const notifyUnconfirmed = useUnconfirmedWriteNotice();
  return (report: KeptCopyReport) => {
    switch (report.type) {
      case "saved":
        stellaToast.add({
          type: "success",
          title: t("sharepoint.conflict.keptBothSaved"),
        });
        return;
      case "not_requested":
        stellaToast.add({
          type: "success",
          title: t("sharepoint.conflict.keptBoth"),
        });
        return;
      case "unanswered":
        stellaToast.add({
          type: "success",
          title: t("sharepoint.conflict.keptBoth"),
        });
        notifyUnconfirmed();
        return;
      case "failed":
        stellaToast.add({
          type: "success",
          title: t("sharepoint.conflict.keptBoth"),
        });
        notifyUserError(report.error, t("sharepoint.conflict.copyNotSaved"));
        analytics.captureError(report.error, {
          fingerprintKey: "useConflictDecision:copyNotSaved",
          scope: {
            type: "handler",
            handlerId: "useConflictDecision:copyNotSaved",
          },
        });
        return;
      default:
        report satisfies never;
        panic("Unhandled kept copy report");
    }
  };
};

/**
 * Saves a redline of SharePoint's version against the refused one as a
 * derived version; the current version stays SharePoint's.
 */
const compareConflictVersions = async ({
  workspaceId,
  entityId,
  conflict: { filePropertyId, localVersionId, remoteVersionId },
}: DecisionVariables) => {
  if (filePropertyId === null || remoteVersionId === null) {
    return panic("A conflict offered for comparison names both versions");
  }
  const compared = await invokeCapability(
    "documents.compare",
    async (request) =>
      unwrapApiResponse(
        await api
          .documents({ workspaceId })
          .document({ documentId: entityId })
          .compare.post(
            {
              filePropertyId,
              selection: {
                type: "versions",
                baseVersionId: remoteVersionId,
                targetVersionIds: [localVersionId],
              },
              mode: "strict",
              granularity: "word",
              baseTrackedChanges: "accept",
              targetTrackedChanges: "accept",
              output: { type: "version" },
            },
            request,
          ),
      ),
  );
  const result = compared.results.at(0);
  if (result?.status !== "created") {
    return Result.err(
      new ClientOperationError({
        action: "sharepoint.conflict.compare",
        message:
          result?.status === "failed"
            ? result.error.message
            : "The comparison was not saved",
      }),
    );
  }
  return Result.ok({
    versionNumber: result.file.versionNumber,
    unresolvedCount: countUnresolvedTrackedChanges(
      result.unresolvedTrackedChanges,
    ),
  });
};

type ConflictDecisionOptions = {
  workspaceId: string;
  onDecided: () => void;
  /** The copy waits for the member to confirm who will read it. */
  onCopyUnconfirmed: (copy: KeptDocument) => void;
};

const useConflictDecision = ({
  workspaceId: matterId,
  onDecided,
  onCopyUnconfirmed,
}: ConflictDecisionOptions) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const reportKeptBoth = useKeptBothReport();
  const startWait = useSharepointWriteWait();
  const submit = useSharepointSaveSubmit(matterId);
  return useResourceMutation({
    resource: { mutation: "resolveSharepointConflict" },
    mutationFn: async (variables: DecisionVariables) => {
      const { workspaceId, entityId, conflict, choice } = variables;
      const { decision } = choice;
      // The comparison is saved first, so a decision is recorded only for a
      // comparison that exists.
      const comparedVersion =
        decision === SHAREPOINT_SYNC_CONFLICT_DECISION.compared
          ? readQueryResult(await compareConflictVersions(variables))
          : null;
      const resolved = await invokeCapability(
        "sharepoint.conflicts.resolve",
        async (request) =>
          unwrapApiResponse(
            await api.sharepoint
              .conflicts({ workspaceId })({ entityId })({
                conflictId: conflict.id,
              })
              .resolve.post({ resolution: decision }, request),
          ),
      );
      const savedCopy =
        choice.decision === SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth &&
        choice.copy === SHAREPOINT_KEPT_COPY.besideOriginal &&
        resolved.keptDocument !== null
          ? await saveCopyBesideOriginal({
              workspaceId,
              originalId: entityId,
              copy: resolved.keptDocument,
              confirmAccessWarning: false,
              submit,
              stillWaiting: startWait(),
            })
          : NOT_REQUESTED;
      return { decision, comparedVersion, result: resolved.result, savedCopy };
    },
    onSuccess: ({ decision, comparedVersion, result, savedCopy }) => {
      if (result === SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved) {
        // Another decision closed it first: this one changed nothing.
        stellaToast.add({
          type: "info",
          title: t("sharepoint.conflict.nothingOpen"),
        });
        onDecided();
        return;
      }
      switch (decision) {
        case SHAREPOINT_SYNC_CONFLICT_DECISION.compared:
          stellaToast.add({
            type: "success",
            title: t("sharepoint.conflict.compared", {
              versionNumber: comparedVersion?.versionNumber ?? 0,
            }),
            description:
              comparedVersion !== null && comparedVersion.unresolvedCount > 0
                ? t("sharepoint.conflict.comparedUnresolved", {
                    count: comparedVersion.unresolvedCount,
                  })
                : undefined,
          });
          break;
        case SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth:
          // The decision is recorded; the dialog stays to ask about the copy.
          if (savedCopy.type === "unconfirmed") {
            onCopyUnconfirmed(savedCopy.copy);
            return;
          }
          reportKeptBoth(savedCopy);
          break;
        case SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed:
          stellaToast.add({
            type: "success",
            title: t("sharepoint.conflict.dismissed"),
          });
          break;
        default:
          decision satisfies never;
          panic("Unhandled SharePoint sync conflict decision");
      }
      onDecided();
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
      analytics.captureError(error, {
        fingerprintKey: "useConflictDecision:failure",
        scope: { type: "handler", handlerId: "useConflictDecision:failure" },
      });
    },
  });
};

type ConfirmedCopyVariables = SharepointDocumentRef & {
  /** The document whose SharePoint file the copy goes beside. */
  originalId: string;
  fileName: string;
};

/** Saves a kept copy again once the member confirmed who will read it. */
const useConfirmedCopySave = (matterId: string, onSaved: () => void) => {
  const reportKeptBoth = useKeptBothReport();
  const startWait = useSharepointWriteWait();
  const submit = useSharepointSaveSubmit(matterId);
  return useResourceMutation({
    resource: { mutation: "createSharepointLink" },
    mutationFn: async ({
      workspaceId,
      entityId,
      originalId,
      fileName,
    }: ConfirmedCopyVariables) =>
      await saveCopyBesideOriginal({
        workspaceId,
        originalId,
        copy: { entityId, fileName },
        confirmAccessWarning: true,
        submit,
        stillWaiting: startWait(),
      }),
    onSuccess: (outcome) => {
      if (outcome.type === "unconfirmed") {
        panic("A confirmed copy is not asked about again");
      }
      reportKeptBoth(outcome);
      onSaved();
    },
    onError: (error) => {
      reportKeptBoth({ type: "failed", error });
      onSaved();
    },
  });
};

/** A kept copy waiting for the member to confirm who will read it. */
type CopyAccessState =
  { type: "closed" } | { type: "confirming"; copy: KeptDocument };

/**
 * Asks what to do about a version that did not reach SharePoint: compare it
 * with SharePoint's, copy it into a new document, or keep the current
 * version. Every choice keeps both versions in the document's history.
 */
export const SharepointConflictDialog = ({
  workspaceId,
  entityId,
  open,
  onOpenChange,
}: SharepointDocumentRef & SharepointConflictPromptState) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {open ? (
      <SharepointConflictDialogBody
        entityId={entityId}
        onClose={() => onOpenChange(false)}
        workspaceId={workspaceId}
      />
    ) : null}
  </Dialog>
);

const SharepointConflictDialogBody = ({
  workspaceId,
  entityId,
  onClose,
}: SharepointDocumentRef & { onClose: () => void }) => {
  const t = useTranslations();
  const view = queryView(
    useQuery(sharepointConflictsOptions({ workspaceId, entityId })),
  );
  useQueryViewError(view, "SharepointConflictDialog:query");
  const [copyAccess, setCopyAccess] = useState<CopyAccessState>({
    type: "closed",
  });
  const decide = useConflictDecision({
    workspaceId,
    onDecided: onClose,
    onCopyUnconfirmed: (copy) => setCopyAccess({ type: "confirming", copy }),
  });
  const saveCopy = useConfirmedCopySave(workspaceId, onClose);
  const reportKeptBoth = useKeptBothReport();
  const access = useSharepointAccess();
  // The newest open conflict; an empty list means it was settled elsewhere.
  const conflict = view.type === "items" ? view.items.at(0) : undefined;
  // The copy can go to SharePoint only with the member's own write grant.
  const copyBesideOffered =
    access.type === "items" &&
    access.items.type === SHAREPOINT_ACCESS.enabled &&
    access.items.sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
    sharepointWriteAccess(access.items.connection) ===
      SHAREPOINT_WRITE_ACCESS.granted;

  if (copyAccess.type === "confirming") {
    const { copy } = copyAccess;
    return (
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("sharepoint.conflict.title")}</DialogTitle>
        </DialogHeader>
        <SharepointAccessWarningStep
          confirmLabel={t("sharepoint.save.title")}
          dismissLabel={t("common.cancel")}
          onConfirm={() =>
            saveCopy.mutate({
              workspaceId,
              entityId: copy.entityId,
              originalId: entityId,
              fileName: copy.fileName,
            })
          }
          onDismiss={() => {
            reportKeptBoth(NOT_REQUESTED);
            onClose();
          }}
          pending={saveCopy.isPending}
          workspaceId={workspaceId}
        />
      </DialogPopup>
    );
  }

  return (
    <DialogPopup>
      <DialogHeader>
        <DialogTitle>{t("sharepoint.conflict.title")}</DialogTitle>
        {view.type === "empty" && (
          <DialogDescription>
            {t("sharepoint.conflict.nothingOpen")}
          </DialogDescription>
        )}
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-3">
        {conflict === undefined ? (
          <QueryViewFeedback view={view} />
        ) : (
          <ConflictChoices
            conflict={conflict}
            copyBesideOffered={copyBesideOffered}
            decide={(choice) =>
              decide.mutate({ workspaceId, entityId, conflict, choice })
            }
            pending={decide.isPending ? decide.variables.choice.decision : null}
          />
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose
          disabled={decide.isPending}
          render={<Button variant="ghost" />}
        >
          {t("sharepoint.conflict.later")}
        </DialogClose>
      </DialogFooter>
    </DialogPopup>
  );
};

const ConflictChoices = ({
  conflict,
  copyBesideOffered,
  decide,
  pending,
}: {
  conflict: SharepointSyncConflict;
  /** Whether keeping both may also save the copy beside the original. */
  copyBesideOffered: boolean;
  decide: (choice: ConflictChoice) => void;
  pending: SharepointSyncConflictDecision | null;
}) => {
  const t = useTranslations();
  const [copy, setCopy] = useState<SharepointKeptCopy>(
    SHAREPOINT_KEPT_COPY.matter,
  );
  const prompt = sharepointConflictPrompt(conflict);
  const choose = (decision: SharepointSyncConflictDecision) => {
    switch (decision) {
      case SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth:
        decide({
          decision,
          copy: copyBesideOffered ? copy : SHAREPOINT_KEPT_COPY.matter,
        });
        return;
      case SHAREPOINT_SYNC_CONFLICT_DECISION.compared:
      case SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed:
        decide({ decision });
        return;
      default:
        decision satisfies never;
        panic("Unhandled SharePoint sync conflict decision");
    }
  };
  return (
    <>
      {/* Ticking the copy beside the original is lost on close. */}
      <DialogFormState dirty={copy !== SHAREPOINT_KEPT_COPY.matter} />
      <p className="text-sm">{t(prompt.messageKey)}</p>
      <ul className="flex flex-col gap-2">
        {prompt.choices.map((choice) => (
          <li
            key={choice.decision}
            className="flex items-start justify-between gap-3 rounded-md border p-3"
          >
            <div className="flex flex-col gap-2">
              <p className="text-muted-foreground text-xs">
                {t(choice.descriptionKey)}
              </p>
              {copyBesideOffered &&
                choice.decision ===
                  SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth && (
                  <Label className="text-xs" variant="choice">
                    <Checkbox
                      checked={copy === SHAREPOINT_KEPT_COPY.besideOriginal}
                      disabled={pending !== null}
                      onCheckedChange={(checked) =>
                        setCopy(
                          checked
                            ? SHAREPOINT_KEPT_COPY.besideOriginal
                            : SHAREPOINT_KEPT_COPY.matter,
                        )
                      }
                    />
                    {t("sharepoint.conflict.saveCopyBeside")}
                  </Label>
                )}
            </div>
            <Button
              className="shrink-0"
              disabled={pending !== null && pending !== choice.decision}
              disabledReason={t("common.saving")}
              loading={pending === choice.decision}
              onClick={() => choose(choice.decision)}
              size="sm"
              variant="outline"
            >
              {t(choice.labelKey)}
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
};

// A detached finalize can publish a document version without a live editor
// to push it. Compare the same two records as the Versions panel on reopen.
const PublishedVersionNotice = ({
  workspaceId,
  entityId,
  syncedVersionId,
}: SharepointDocumentRef & { syncedVersionId: string | null }) => {
  const t = useTranslations();
  const versions = queryView(
    useQuery(entityVersionsOptions({ workspaceId, entityId })),
  );
  useQueryViewError(versions, "SharepointEditorNotice:versions");
  const currentVersion = useSettledCurrentVersion({
    workspaceId,
    entityId,
    syncedVersionId,
    currentVersionId:
      versions.type === "items" ? versions.items.currentVersionId : null,
  });
  if (currentVersion !== SHAREPOINT_CURRENT_VERSION.notSent) {
    return null;
  }
  return (
    <div aria-live="polite" className="shrink-0 px-3 pt-3" role="status">
      <ReviewOutOfDateNotice
        reasons={[{ id: currentVersion, label: t(NOT_IN_SHAREPOINT_KEY) }]}
      />
    </div>
  );
};

export const SharepointEditorNotice = ({
  workspaceId,
  entityId,
  conflictPrompt,
}: SharepointDocumentRef & {
  conflictPrompt: SharepointConflictPromptState;
}) => {
  const access = useSharepointAccess();
  if (
    access.type !== "items" ||
    access.items.type !== SHAREPOINT_ACCESS.enabled
  ) {
    return null;
  }
  return (
    <LinkedEditorNotice
      conflictPrompt={conflictPrompt}
      entityId={entityId}
      workspaceId={workspaceId}
    />
  );
};

const LinkedEditorNotice = ({
  workspaceId,
  entityId,
  conflictPrompt,
}: SharepointDocumentRef & {
  conflictPrompt: SharepointConflictPromptState;
}) => {
  const t = useTranslations();
  const link = queryView(
    useQuery(sharepointLinkOptions({ workspaceId, entityId })),
  );
  useQueryViewError(link, "SharepointEditorNotice:link");
  const linked =
    link.type === "items" && link.items.type === SHAREPOINT_LINK_READ.linked
      ? link.items.link
      : null;
  const conflicts = queryView(
    useQuery({
      ...sharepointConflictsOptions({ workspaceId, entityId }),
      enabled: linked !== null,
    }),
  );
  useQueryViewError(conflicts, "SharepointEditorNotice:conflicts");
  const openConflicts = (() => {
    switch (conflicts.type) {
      case "items":
        return conflicts.items.length;
      case "empty":
        return 0;
      case "pending":
      case "error":
        return null;
      default:
        conflicts satisfies never;
        return panic("Unhandled query view");
    }
  })();
  if (linked === null || openConflicts === null) {
    return null;
  }
  const notice = sharepointEditorNotice({
    status: linked.status,
    openConflicts,
  });
  return (
    <>
      <SharepointConflictDialog
        entityId={entityId}
        workspaceId={workspaceId}
        {...conflictPrompt}
      />
      {notice === SHAREPOINT_EDITOR_NOTICE.none &&
        linked.mode === SHAREPOINT_FILE_LINK_MODE.synced &&
        linked.status === SHAREPOINT_FILE_LINK_STATUS.inSync && (
          <PublishedVersionNotice
            entityId={entityId}
            workspaceId={workspaceId}
            syncedVersionId={linked.syncedVersionId}
          />
        )}
      {notice !== SHAREPOINT_EDITOR_NOTICE.none && (
        <div aria-live="polite" className="shrink-0 px-3 pt-3" role="status">
          <ReviewOutOfDateNotice
            {...(notice === SHAREPOINT_EDITOR_NOTICE.conflict
              ? {
                  actionLabel: t("sharepoint.conflict.choose"),
                  onAction: () => conflictPrompt.onOpenChange(true),
                }
              : {})}
            reasons={[
              {
                id: notice,
                label: t(
                  notice === SHAREPOINT_EDITOR_NOTICE.conflict
                    ? "sharepoint.conflict.notice"
                    : "sharepoint.conflict.changedInSharepoint",
                ),
              },
            ]}
          />
        </div>
      )}
    </>
  );
};

/**
 * The way back to an open conflict from the document's linked-file section,
 * once the editor that saw the refusal is closed.
 */
export const SharepointConflictEntry = ({
  workspaceId,
  entityId,
}: SharepointDocumentRef) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const conflicts = queryView(
    useQuery(sharepointConflictsOptions({ workspaceId, entityId })),
  );
  useQueryViewError(conflicts, "SharepointConflictEntry:query");
  const offered = conflicts.type === "items" && conflicts.items.length > 0;
  // A decision settles the conflict before the dialog may ask about the copy
  // it made, so an open dialog outlasts the entry.
  if (!offered && !open) {
    return null;
  }
  return (
    <>
      {offered && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs">{t("sharepoint.conflict.notice")}</p>
          <Button onClick={() => setOpen(true)} size="sm" variant="outline">
            {t("sharepoint.conflict.choose")}
          </Button>
        </div>
      )}
      <SharepointConflictDialog
        entityId={entityId}
        onOpenChange={setOpen}
        open={open}
        workspaceId={workspaceId}
      />
    </>
  );
};
