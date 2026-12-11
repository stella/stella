import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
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

import {
  SHAREPOINT_EDITOR_NOTICE,
  SHAREPOINT_KEPT_COPY,
  sharepointConflictPrompt,
  sharepointEditorNotice,
  type SharepointKeptCopy,
} from "./sharepoint-conflict-dialog.logic";
import { postSharepointLink } from "./sharepoint-save-dialog";
import { sharepointCopyName } from "./sharepoint-save.logic";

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

/**
 * Saves the copy keeping both made as a new file in the SharePoint folder
 * holding the original. The decision stands either way, so a refusal is the
 * outcome, not the mutation's failure.
 */
const saveCopyBesideOriginal = async ({
  workspaceId,
  originalId,
  copy,
}: {
  workspaceId: string;
  originalId: string;
  copy: { entityId: string; fileName: string };
}) =>
  await Result.tryPromise({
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
        },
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
  return Result.ok(result.file.versionNumber);
};

const useConflictDecision = (onDecided: () => void) => {
  const t = useTranslations();
  const analytics = useAnalytics();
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
            })
          : null;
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
              versionNumber: comparedVersion ?? 0,
            }),
          });
          break;
        case SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth:
          stellaToast.add({
            type: "success",
            title:
              savedCopy !== null && Result.isOk(savedCopy)
                ? t("sharepoint.conflict.keptBothSaved")
                : t("sharepoint.conflict.keptBoth"),
          });
          if (savedCopy !== null && Result.isError(savedCopy)) {
            notifyUserError(
              savedCopy.error,
              t("sharepoint.conflict.copyNotSaved"),
            );
            analytics.captureError(savedCopy.error, {
              fingerprintKey: "useConflictDecision:copyNotSaved",
              scope: {
                type: "handler",
                handlerId: "useConflictDecision:copyNotSaved",
              },
            });
          }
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
  const decide = useConflictDecision(onClose);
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

/**
 * Tells a person editing a linked document that its SharePoint file moved on:
 * a newer file waits to be taken, or a version SharePoint refused waits for a
 * decision. Renders nothing for a document without a synced link.
 */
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
  if (conflicts.type !== "items" || conflicts.items.length === 0) {
    return null;
  }
  return (
    <div className="flex items-center justify-between gap-2">
      <p className="text-xs">{t("sharepoint.conflict.notice")}</p>
      <Button onClick={() => setOpen(true)} size="sm" variant="outline">
        {t("sharepoint.conflict.choose")}
      </Button>
      <SharepointConflictDialog
        entityId={entityId}
        onOpenChange={setOpen}
        open={open}
        workspaceId={workspaceId}
      />
    </div>
  );
};
