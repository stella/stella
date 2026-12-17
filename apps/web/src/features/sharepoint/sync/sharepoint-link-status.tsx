import { useState } from "react";

import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_LINK_KEEPER,
  SHAREPOINT_LINK_SYNC_RESULT,
} from "@stll/api-contract/sharepoint";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { useKeyedState } from "@stll/ui/effects";
import { ListItemStatus } from "@stll/ui/list";
import { stellaToast } from "@stll/ui/toast";

import { workspaceMemberOptions } from "@/components/member-combobox";
import { SharepointAccessWarningDialog } from "@/features/sharepoint/sharepoint-access-warning-dialog";
import { isSharepointAccessWarningRefusal } from "@/features/sharepoint/sharepoint-access-warning.logic";
import {
  SHAREPOINT_ACCESS,
  SHAREPOINT_FILE_GRANT,
  type SharepointAccess,
  sharepointConnectionState,
} from "@/features/sharepoint/sharepoint-access.logic";
import {
  useSharepointAccess,
  useSharepointConnect,
  useSharepointViewer,
} from "@/features/sharepoint/sharepoint-hooks";
import {
  SHAREPOINT_LINK_READ,
  sharepointConflictsOptions,
  type SharepointDocumentRef,
  type SharepointLink,
  sharepointLinkOptions,
} from "@/features/sharepoint/sharepoint-queries";
import { usePermissions } from "@/hooks/use-permissions";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { workspaceMembersOptions } from "@/lib/workspaces/queries/workspace-members";

import {
  SharepointConflictDialog,
  SharepointConflictEntry,
} from "./sharepoint-conflict-dialog";
import {
  SHAREPOINT_PUSH_PLAN,
  sharepointPushPlan,
} from "./sharepoint-conflict-dialog.logic";
import {
  SHAREPOINT_LINK_ACTION,
  SHAREPOINT_LINK_KEEPING,
  sharepointCurrentVersion,
  type SharepointLinkAction,
  type SharepointLinkKeeping,
  sharepointLinkSummary,
  sharepointShownCurrentVersion,
} from "./sharepoint-link-status.logic";
import { SharepointSaveDialog } from "./sharepoint-save-dialog";
import { useSharepointSaveUnderway } from "./sharepoint-save-underway";
import {
  SHAREPOINT_SAVE_OFFER,
  sharepointSaveOffer,
} from "./sharepoint-save.logic";
import { useSharepointPushAfterPublish } from "./use-sharepoint-push-after-publish";

type SharepointLinkStatusProps = SharepointDocumentRef & {
  /** The current version's file name; null before the first publish. */
  currentFileName: string | null;
  /** The document's current version, as the version history reads it. */
  currentVersionId: string | null;
};

/**
 * Where a document imported from SharePoint or OneDrive came from, who keeps
 * it up to date and what the last check found. A published document without
 * a link offers to save it there instead. Renders nothing while the
 * organization does not offer SharePoint.
 */
export const SharepointLinkStatus = ({
  workspaceId,
  entityId,
  currentFileName,
  currentVersionId,
}: SharepointLinkStatusProps) => {
  const access = useSharepointAccess();
  if (
    access.type !== "items" ||
    access.items.type !== SHAREPOINT_ACCESS.enabled
  ) {
    return null;
  }
  return (
    <SharepointLinkRead
      access={access.items}
      currentFileName={currentFileName}
      currentVersionId={currentVersionId}
      entityId={entityId}
      workspaceId={workspaceId}
    />
  );
};

type EnabledAccess = Extract<
  SharepointAccess,
  { type: typeof SHAREPOINT_ACCESS.enabled }
>;

const SharepointLinkRead = ({
  access,
  workspaceId,
  entityId,
  currentFileName,
  currentVersionId,
}: SharepointLinkStatusProps & { access: EnabledAccess }) => {
  const view = queryView(
    useQuery(sharepointLinkOptions({ workspaceId, entityId })),
  );
  useQueryViewError(view, "SharepointLinkStatus:query");
  if (view.type !== "items") {
    return null;
  }
  switch (view.items.type) {
    case SHAREPOINT_LINK_READ.linked:
      return (
        <SharepointLinkSection
          access={access}
          currentVersionId={currentVersionId}
          entityId={entityId}
          link={view.items.link}
          workspaceId={workspaceId}
        />
      );
    case SHAREPOINT_LINK_READ.notLinked:
      return (
        <SharepointSaveEntry
          access={access}
          currentFileName={currentFileName}
          entityId={entityId}
          workspaceId={workspaceId}
        />
      );
    default:
      view.items satisfies never;
      return panic("Unhandled SharePoint link read");
  }
};

const READING = "reading";

type SettledCurrentVersionArgs = SharepointDocumentRef & {
  syncedVersionId: string | null;
  currentVersionId: string | null;
};

/**
 * Where the current version stands, as the page may say it. The version
 * history and the link are read separately, so while either is read again
 * one may be newer than the other: a new "not sent" waits for both.
 */
const useSettledCurrentVersion = ({
  workspaceId,
  entityId,
  syncedVersionId,
  currentVersionId,
}: SettledCurrentVersionArgs) => {
  const saveUnderway = useSharepointSaveUnderway(entityId);
  const linkReads = useIsFetching({
    queryKey: sharepointLinkOptions({ workspaceId, entityId }).queryKey,
  });
  const versionReads = useIsFetching({
    queryKey: entitiesKeys.versions(workspaceId, entityId),
  });
  const verdict = sharepointCurrentVersion({
    syncedVersionId,
    currentVersionId,
    saveUnderway,
  });
  const reading = linkReads + versionReads > 0;
  // A read starts before its answer changes either side, so the verdict
  // taken when the key turns to "reading" is the one from before.
  const [beforeReads] = useKeyedState(reading ? READING : verdict, verdict);
  return sharepointShownCurrentVersion({ verdict, beforeReads, reading });
};

/** Saving a document without a link as a new SharePoint or OneDrive file. */
const SharepointSaveEntry = ({
  access,
  workspaceId,
  entityId,
  currentFileName,
}: Omit<SharepointLinkStatusProps, "currentVersionId"> & {
  access: EnabledAccess;
}) => {
  const t = useTranslations();
  const canUpdate = usePermissions({ entity: ["update"] });
  const [open, setOpen] = useState(false);
  const offer = sharepointSaveOffer({
    sync: access.sync,
    enabledCapabilities: access.enabledCapabilities,
    canUpdate,
    currentFileName,
  });
  if (offer.type === SHAREPOINT_SAVE_OFFER.hidden) {
    return null;
  }
  return (
    <section
      aria-label={t("sharepoint.title")}
      className="flex items-center justify-between gap-2 border-b px-3 py-2.5"
    >
      <h3 className="text-xs font-medium">{t("sharepoint.title")}</h3>
      <Button onClick={() => setOpen(true)} size="xs" variant="outline">
        {t("sharepoint.save.title")}
      </Button>
      <SharepointSaveDialog
        entityId={entityId}
        fileName={offer.fileName}
        onOpenChange={setOpen}
        open={open}
        workspaceId={workspaceId}
      />
    </section>
  );
};

const SharepointLinkSection = ({
  access,
  workspaceId,
  entityId,
  link,
  currentVersionId,
}: SharepointDocumentRef & {
  access: EnabledAccess;
  link: SharepointLink;
  currentVersionId: string | null;
}) => {
  const t = useTranslations();
  const viewer = useSharepointViewer();
  const canUpdate = usePermissions({ entity: ["update"] });
  const currentVersion = useSettledCurrentVersion({
    workspaceId,
    entityId,
    syncedVersionId: link.syncedVersionId,
    currentVersionId,
  });
  const conflicts = queryView(
    useQuery({
      ...sharepointConflictsOptions({ workspaceId, entityId }),
      // The conflict entry reads the same list, for members who may edit.
      enabled: canUpdate,
    }),
  );
  useQueryViewError(conflicts, "SharepointLinkStatus:conflicts");
  const sending = useSharepointPushAfterPublish({ workspaceId, entityId });
  const summary = sharepointLinkSummary({
    link,
    viewerUserId: viewer.userId,
    connection: sharepointConnectionState(access.connection),
    sync: access.sync,
    currentVersion,
    conflictPending: conflicts.type === "items" && conflicts.items.length > 0,
    canSend:
      canUpdate &&
      sharepointPushPlan({
        sync: access.sync,
        connection: access.connection,
        enabledCapabilities: access.enabledCapabilities,
        linkMode: link.mode,
      }) === SHAREPOINT_PUSH_PLAN.push,
  });
  const becomesKeeper = summary.actions.some(
    (action) =>
      action === SHAREPOINT_LINK_ACTION.keepUpToDate ||
      action === SHAREPOINT_LINK_ACTION.takeOver,
  );

  return (
    <section
      aria-label={t("sharepoint.link.title")}
      className="flex flex-col gap-1.5 border-b px-3 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium">{t("sharepoint.link.title")}</h3>
        <a
          className="text-muted-foreground hover:text-foreground text-xs underline-offset-2 hover:underline"
          href={sanitizeHref(link.webUrl)}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t("sharepoint.link.open")}
        </a>
      </div>
      <p className="text-muted-foreground text-xs">
        <KeepingLine keeping={summary.keeping} workspaceId={workspaceId} />
      </p>
      {summary.status !== null && (
        // A status here is a sentence, so it wraps where a list row's status
        // stays on one line.
        <ListItemStatus
          className="items-baseline whitespace-normal"
          tone={summary.status.tone}
        >
          {t(summary.status.key)}
        </ListItemStatus>
      )}
      {canUpdate && (
        <>
          <SharepointConflictEntry
            entityId={entityId}
            workspaceId={workspaceId}
          />
          <LinkActions
            actions={summary.actions}
            entityId={entityId}
            onSendCurrentVersion={sending.sendCurrentVersion}
            workspaceId={workspaceId}
          />
          {/* Where a refused send asks what to keep. */}
          <SharepointConflictDialog
            entityId={entityId}
            workspaceId={workspaceId}
            {...sending.conflictPrompt}
          />
          {becomesKeeper && (
            <p className="text-muted-foreground text-xs">
              {t("sharepoint.sync.consent")}
            </p>
          )}
        </>
      )}
    </section>
  );
};

const KeepingLine = ({
  keeping,
  workspaceId,
}: {
  keeping: SharepointLinkKeeping;
  workspaceId: string;
}) => {
  const t = useTranslations();
  switch (keeping.type) {
    case SHAREPOINT_LINK_KEEPING.snapshot:
      return t("sharepoint.link.keeping.snapshot");
    case SHAREPOINT_LINK_KEEPING.viewer:
      return t("sharepoint.link.keeping.viewer");
    case SHAREPOINT_LINK_KEEPING.member:
      return (
        <MemberKeeping userId={keeping.userId} workspaceId={workspaceId} />
      );
    case SHAREPOINT_LINK_KEEPING.nobody:
      return t("sharepoint.link.keeping.nobody");
    default:
      keeping satisfies never;
      return panic("Unhandled SharePoint link keeper");
  }
};

const MemberKeeping = ({
  userId,
  workspaceId,
}: {
  userId: string;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const members = queryView(useQuery(workspaceMembersOptions(workspaceId)));
  useQueryViewError(members, "SharepointLinkStatus:members");
  const name =
    members.type === "items"
      ? workspaceMemberOptions(members.items).find(
          (member) => member.userId === userId,
        )?.name
      : undefined;
  return name === undefined || name.length === 0
    ? t("sharepoint.link.keeping.anotherMember")
    : t("sharepoint.link.keeping.member", { name });
};

const ACTION_LABEL = {
  [SHAREPOINT_LINK_ACTION.keepUpToDate]: "sharepoint.sync.keepUpToDate",
  [SHAREPOINT_LINK_ACTION.checkNow]: "sharepoint.link.checkNow",
  [SHAREPOINT_LINK_ACTION.takeOver]: "sharepoint.link.takeOver",
  [SHAREPOINT_LINK_ACTION.reconnect]: "common.reconnect",
  [SHAREPOINT_LINK_ACTION.sendCurrentVersion]: "sharepoint.link.send",
  [SHAREPOINT_LINK_ACTION.stopKeeping]: "sharepoint.link.stopKeeping",
  [SHAREPOINT_LINK_ACTION.unlink]: "sharepoint.link.unlink",
} as const satisfies Record<SharepointLinkAction, TranslationKey>;

const LinkActions = ({
  actions,
  workspaceId,
  entityId,
  onSendCurrentVersion,
}: SharepointDocumentRef & {
  actions: readonly SharepointLinkAction[];
  onSendCurrentVersion: () => void;
}) => {
  const t = useTranslations();
  const document = { workspaceId, entityId };
  const { update, sync, unlink } = useSharepointLinkWrites();
  const connect = useSharepointConnect();
  const pending =
    update.isPending || sync.isPending || unlink.isPending || connect.isPending;
  const [accessWarning, setAccessWarning] = useState<AccessWarningState>({
    type: "closed",
  });

  // The organization may ask who will read the document's new versions:
  // the refusal changed nothing, so the member confirms and it goes again.
  const keepUpToDate = (body: SyncedLinkBody) => {
    update.mutate(
      { ...document, body },
      {
        onError: (error) => {
          if (isSharepointAccessWarningRefusal(error)) {
            setAccessWarning({ type: "confirming", body });
          }
        },
      },
    );
  };

  const run = (action: SharepointLinkAction) => {
    switch (action) {
      case SHAREPOINT_LINK_ACTION.keepUpToDate:
        keepUpToDate({ mode: SHAREPOINT_FILE_LINK_MODE.synced });
        return;
      case SHAREPOINT_LINK_ACTION.takeOver:
        keepUpToDate({
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
          keptBy: SHAREPOINT_LINK_KEEPER.caller,
        });
        return;
      case SHAREPOINT_LINK_ACTION.stopKeeping:
        update.mutate({
          ...document,
          body: { mode: SHAREPOINT_FILE_LINK_MODE.snapshot },
        });
        return;
      case SHAREPOINT_LINK_ACTION.checkNow:
        sync.mutate(document);
        return;
      case SHAREPOINT_LINK_ACTION.reconnect:
        connect.mutate({ capabilities: SHAREPOINT_FILE_GRANT.read });
        return;
      case SHAREPOINT_LINK_ACTION.sendCurrentVersion:
        onSendCurrentVersion();
        return;
      case SHAREPOINT_LINK_ACTION.unlink:
        unlink.mutate(document);
        return;
      default:
        action satisfies never;
        panic("Unhandled SharePoint link action");
    }
  };

  return (
    <div className="flex flex-wrap gap-1">
      {actions.map((action) => (
        <Button
          disabled={pending}
          disabledReason={t("sharepoint.link.busy")}
          key={action}
          onClick={() => run(action)}
          size="xs"
          variant={
            action === SHAREPOINT_LINK_ACTION.unlink ? "ghost" : "outline"
          }
        >
          {t(ACTION_LABEL[action])}
        </Button>
      ))}
      <SharepointAccessWarningDialog
        confirmLabel={t("sharepoint.sync.keepUpToDate")}
        onCancel={() => {
          setAccessWarning({ type: "closed" });
        }}
        onConfirm={() => {
          if (accessWarning.type === "confirming") {
            update.mutate({
              ...document,
              body: { ...accessWarning.body, confirmAccessWarning: true },
            });
          }
          setAccessWarning({ type: "closed" });
        }}
        open={accessWarning.type === "confirming"}
        pending={update.isPending}
        workspaceId={workspaceId}
      />
    </div>
  );
};

type UpdateLinkBody = Parameters<
  ReturnType<ReturnType<typeof api.sharepoint.links>>["patch"]
>[0];

type SyncedLinkBody = Extract<
  UpdateLinkBody,
  { mode: typeof SHAREPOINT_FILE_LINK_MODE.synced }
>;

type AccessWarningState =
  { type: "closed" } | { type: "confirming"; body: SyncedLinkBody };

const linkEndpoint = ({ workspaceId, entityId }: SharepointDocumentRef) =>
  api.sharepoint.links({ workspaceId })({ entityId });

// Each write refreshes the document's queries, its link read included.
const useSharepointLinkWrites = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  const failed = (handlerId: string) => (error: Error) => {
    notifyUserError(error, t("errors.actionFailed"));
    analytics.captureError(error, {
      fingerprintKey: `${handlerId}:failure`,
      scope: { type: "handler", handlerId: `${handlerId}:failure` },
    });
  };

  const update = useResourceMutation({
    resource: { mutation: "updateSharepointLink" },
    mutationFn: async ({
      body,
      ...document
    }: SharepointDocumentRef & { body: UpdateLinkBody }) =>
      await invokeCapability("sharepoint.links.update", async (request) =>
        unwrapApiResponse(await linkEndpoint(document).patch(body, request)),
      ),
    onError: (error) => {
      // The action asks the member to confirm instead.
      if (isSharepointAccessWarningRefusal(error)) {
        return;
      }
      failed("useSharepointLinkUpdate")(error);
    },
  });

  const sync = useResourceMutation({
    resource: { mutation: "syncSharepointLink" },
    mutationFn: async (document: SharepointDocumentRef) =>
      await invokeCapability("sharepoint.links.sync", async (request) =>
        unwrapApiResponse(
          await linkEndpoint(document).sync.post(undefined, request),
        ),
      ),
    onSuccess: ({ result, versionNumber }) => {
      stellaToast.add({
        type: "success",
        title:
          versionNumber === null
            ? t(
                result === SHAREPOINT_LINK_SYNC_RESULT.deferred
                  ? "sharepoint.link.deferred"
                  : "sharepoint.import.unchanged",
              )
            : t("sharepoint.link.pulled", { versionNumber }),
      });
    },
    onError: async (error, document) => {
      failed("useSharepointLinkSync")(error);
      await queryClient.invalidateQueries({
        queryKey: sharepointLinkOptions(document).queryKey,
      });
    },
  });

  const unlink = useResourceMutation({
    resource: { mutation: "deleteSharepointLink" },
    mutationFn: async (document: SharepointDocumentRef) =>
      await invokeCapability("sharepoint.links.delete", async (request) =>
        unwrapApiResponse(
          await linkEndpoint(document).delete(undefined, request),
        ),
      ),
    onSuccess: () => {
      stellaToast.add({
        type: "success",
        title: t("sharepoint.link.unlinked"),
      });
    },
    onError: failed("useSharepointLinkUnlink"),
  });

  return { update, sync, unlink };
};
