import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  type SharepointSyncConflictDecision,
} from "@stll/api-contract/sharepoint";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SHAREPOINT_ACCESS } from "@/features/sharepoint/sharepoint-access.logic";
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
  SHAREPOINT_CONFLICT_PROMPT,
  SHAREPOINT_EDITOR_NOTICE,
  sharepointConflictPrompt,
  sharepointEditorNotice,
} from "./sharepoint-conflict-dialog.logic";

/** Who opens the dialog: the editor after a refused push, or a "choose" button. */
export type SharepointConflictPromptState = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type DecisionVariables = SharepointDocumentRef & {
  conflict: SharepointSyncConflict;
  decision: SharepointSyncConflictDecision;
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
  return Result.ok(result.file.versionNumber);
};

const useConflictDecision = (onDecided: () => void) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  return useResourceMutation({
    resource: { mutation: "resolveSharepointConflict" },
    mutationFn: async (variables: DecisionVariables) => {
      const { workspaceId, entityId, conflict, decision } = variables;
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
      return {
        decision,
        result: resolved.result,
        comparedVersion,
        keptDocument: resolved.keptDocument,
      };
    },
    onSuccess: ({ decision, result, comparedVersion }) => {
      if (result === SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved) {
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
            title: t("sharepoint.conflict.keptBoth"),
          });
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
 * Asks what to keep when SharePoint did not take a version: compare the two,
 * keep both, or keep SharePoint's alone. Every choice keeps both versions in
 * the document's history.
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
  // The newest open conflict; an empty list means it was settled elsewhere.
  const conflict = view.type === "items" ? view.items.at(0) : undefined;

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
            decide={(decision) =>
              decide.mutate({ workspaceId, entityId, conflict, decision })
            }
            pending={decide.isPending ? decide.variables.decision : null}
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
  decide,
  pending,
}: {
  conflict: SharepointSyncConflict;
  decide: (decision: SharepointSyncConflictDecision) => void;
  pending: SharepointSyncConflictDecision | null;
}) => {
  const t = useTranslations();
  const prompt = sharepointConflictPrompt(conflict);
  switch (prompt.type) {
    case SHAREPOINT_CONFLICT_PROMPT.waiting:
      return <p className="text-sm">{t(prompt.messageKey)}</p>;
    case SHAREPOINT_CONFLICT_PROMPT.decide:
      return (
        <>
          <p className="text-sm">{t(prompt.messageKey)}</p>
          <ul className="flex flex-col gap-2">
            {prompt.choices.map((choice) => (
              <li
                key={choice.decision}
                className="flex items-start justify-between gap-3 rounded-md border p-3"
              >
                <p className="text-muted-foreground text-xs">
                  {t(choice.descriptionKey)}
                </p>
                <Button
                  className="shrink-0"
                  disabled={pending !== null && pending !== choice.decision}
                  disabledReason={t("common.saving")}
                  loading={pending === choice.decision}
                  onClick={() => decide(choice.decision)}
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
    default:
      prompt satisfies never;
      return panic("Unhandled SharePoint conflict prompt");
  }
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
  if (
    linked === null ||
    (conflicts.type !== "items" && conflicts.type !== "empty")
  ) {
    return null;
  }
  const notice = sharepointEditorNotice({
    status: linked.status,
    openConflicts: conflicts.type === "items" ? conflicts.items.length : 0,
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
