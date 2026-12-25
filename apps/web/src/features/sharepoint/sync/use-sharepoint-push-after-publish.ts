import { useState } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SHAREPOINT_WRITE_RUN_OUTCOME,
  type SharepointWriteRunOutcome,
} from "@stll/api-contract/sharepoint";
import { stellaToast } from "@stll/ui/toast";

import { SHAREPOINT_ACCESS } from "@/features/sharepoint/sharepoint-access.logic";
import {
  SHAREPOINT_LINK_READ,
  sharepointAccessOptions,
  type SharepointDocumentRef,
  sharepointLinkOptions,
} from "@/features/sharepoint/sharepoint-queries";
import {
  captureSessionQueryOwner,
  isCurrentSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  type IdempotentRequest,
  useIdempotentSubmit,
} from "@/lib/idempotency/use-idempotent-submit";
import { resourceMutation } from "@/lib/workspace-realtime";

import type { SharepointConflictPromptState } from "./sharepoint-conflict-dialog";
import {
  SHAREPOINT_LOCKED_KEY,
  SHAREPOINT_PUSH_PLAN,
  SHAREPOINT_PUSH_REFUSAL,
  sharepointPushPlan,
  sharepointPushRefusal,
} from "./sharepoint-conflict-dialog.logic";
import { holdSharepointSave } from "./sharepoint-save-underway";
import {
  SHAREPOINT_WRITE_WAIT,
  waitForSharepointWriteRun,
} from "./sharepoint-write-run";
import { useUnconfirmedWriteNotice } from "./use-sharepoint-write-wait";

export type SharepointPublishSync = {
  /**
   * Writes the version just published to the document's SharePoint file.
   * `leaveRoom` runs when SharePoint's file changed first: its version
   * replaces the published one once nobody edits the document, so the
   * editor stops editing.
   */
  pushPublishedVersion: (versionId: string, leaveRoom: () => void) => void;
  /**
   * Writes the document's current version on request, with the same
   * handling as after a save, and says when it landed.
   */
  sendCurrentVersion: (versionId: string) => void;
  /** Opened when SharePoint refused a version because its file changed. */
  conflictPrompt: SharepointConflictPromptState;
};

/** How a push can end; `created` is a new file's outcome. */
type PushedOutcome = Exclude<
  SharepointWriteRunOutcome,
  typeof SHAREPOINT_WRITE_RUN_OUTCOME.created
>;

type PushVersionOptions = {
  /** The version the member means to send. */
  versionId: string;
  onConflict: () => void;
  onResult?: (result: PushedOutcome) => void;
};

type PushStanding = {
  /** False once the member left the page or signed out. */
  stillCurrent: () => boolean;
  /** Whether this tab has another push of the document waiting. */
  overtaken: () => boolean;
};

type QueuePushOptions = {
  queryClient: QueryClient;
  owner: NonNullable<ReturnType<typeof captureSessionQueryOwner>>;
  document: SharepointDocumentRef;
  run: (standing: PushStanding) => Promise<void>;
};

/**
 * Runs one member's pushes of a document one after another. A concurrent push
 * returns superseded while the first upload owns the link. The caller's plan
 * is queued too: the first answer cancels older link reads.
 */
const queuePush = async ({
  queryClient,
  owner,
  document: { workspaceId, entityId },
  run,
}: QueuePushOptions) => {
  const mutations = queryClient.getMutationCache();
  const scope = {
    id: JSON.stringify([
      "sharepoint-push",
      owner.userId,
      owner.organizationId,
      workspaceId,
      entityId,
    ]),
  };
  const queued = mutations.build(queryClient, {
    scope,
    retry: false,
    gcTime: 0,
    mutationFn: async (): Promise<void> =>
      await run({
        stillCurrent: () => isCurrentSessionQueryOwner(queryClient, owner),
        overtaken: () =>
          mutations
            .findAll({ status: "pending" })
            .some(
              (other) =>
                other !== queued && other.options.scope?.id === scope.id,
            ),
      }),
  });
  await queued.execute(undefined);
};

type SharepointPush = SharepointDocumentRef & {
  versionId: string;
  /** Taken at the press, so a repeated press finds the first one's run. */
  request: IdempotentRequest;
};

/** One submission per version of a document. */
const pushSubmission = ({
  workspaceId,
  entityId,
  versionId,
}: Omit<SharepointPush, "request">) => ({
  operation: `sharepoint-push:${workspaceId}:${entityId}`,
  body: { versionId },
});

// A refusal resolves rather than rejects, so it refreshes the document
// too: a refused push may have made SharePoint's file its current version.
const createSharepointPush = (
  queryClient: QueryClient,
  submit: ReturnType<typeof useIdempotentSubmit>,
) =>
  resourceMutation({
    mutation: "pushSharepointLink",
    queryClient,
    mutationFn: async (
      { workspaceId, entityId, versionId, request }: SharepointPush,
      stillCurrent: () => boolean,
    ) =>
      await Result.gen(async function* () {
        const started = yield* Result.await(
          submit.run({
            ...pushSubmission({ workspaceId, entityId, versionId }),
            request,
            send: async (submitted, replay) =>
              await invokeCapability(
                "sharepoint.links.push",
                async (capability) => {
                  const { data, error } = await api.sharepoint
                    .links({ workspaceId })({ entityId })
                    .push.post(submitted, {
                      ...capability,
                      headers: {
                        "Idempotency-Key": replay.headers["Idempotency-Key"],
                        ...capability.headers,
                      },
                    });
                  return error
                    ? Result.err(toAPIError(error))
                    : Result.ok(data);
                },
              ),
          }),
        );
        const write = yield* Result.await(
          waitForSharepointWriteRun({
            workspaceId,
            started,
            stillWaiting: stillCurrent,
          }),
        );
        // The answer is the link as the push left it: a read
        // still on its way began before the write and would put the old
        // version back, so it gives way to the answer.
        const linkKey = sharepointLinkOptions({
          workspaceId,
          entityId,
        }).queryKey;
        if (write.type !== SHAREPOINT_WRITE_WAIT.ended || !stillCurrent()) {
          return Result.ok(write);
        }
        await queryClient.cancelQueries({ queryKey: linkKey, exact: true });
        if (!stillCurrent()) {
          return Result.ok(write);
        }
        queryClient.setQueryData(
          linkKey,
          write.link === null
            ? { type: SHAREPOINT_LINK_READ.notLinked }
            : { type: SHAREPOINT_LINK_READ.linked, link: write.link },
        );
        return Result.ok(write);
      }),
  });

/**
 * The document's sends without a confirmed start, shared by the editor and
 * the document's status: a send after a publish whose answer was lost finds
 * the run the publish started.
 */
const useSharepointPush = (document: SharepointDocumentRef) => {
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit([
    "sharepoint-push",
    document.workspaceId,
    document.entityId,
  ]);
  return {
    preparePush: (versionId: string) =>
      submit.prepare(pushSubmission({ ...document, versionId })),
    push: createSharepointPush(queryClient, submit),
  };
};

/**
 * Writes versions published in the editor back to the document's SharePoint
 * file, when the document follows one and the member may write it. A refusal
 * never loses a version: the conflict it records waits for a decision.
 */
export const useSharepointPushAfterPublish = (
  document: SharepointDocumentRef,
): SharepointPublishSync => {
  const [conflictOpen, setConflictOpen] = useState(false);
  const t = useTranslations();
  const queryClient = useQueryClient();
  // The editor also renders on public routes without a member; nothing is
  // published there.
  const member = useMaybeAuthenticatedUser();
  const { preparePush, push } = useSharepointPush(document);
  const notifyUnconfirmed = useUnconfirmedWriteNotice();

  const failed = (error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "useSharepointPushAfterPublish:failure",
      scope: {
        type: "handler",
        handlerId: "useSharepointPushAfterPublish:failure",
      },
    });
    notifyUserError(error, t("sharepoint.conflict.pushFailed"));
  };

  const notSaved = () => {
    stellaToast.add({
      type: "warning",
      title: t("sharepoint.conflict.notSavedTitle"),
    });
  };

  const pushVersionNow = async (
    {
      versionId,
      request,
      onConflict,
      onResult,
    }: PushVersionOptions & Pick<SharepointPush, "request">,
    { stillCurrent, overtaken }: PushStanding,
  ) => {
    if (member === null || !stillCurrent()) {
      return;
    }
    const planned = await Result.tryPromise(async () => {
      const access = await queryClient.query(
        sharepointAccessOptions({
          organizationId: member.activeOrganizationId,
          userId: member.id,
        }),
      );
      // Most organizations never turn SharePoint on: no link read for them.
      if (!stillCurrent() || access.type !== SHAREPOINT_ACCESS.enabled) {
        return SHAREPOINT_PUSH_PLAN.skip;
      }
      const link = await queryClient.query(sharepointLinkOptions(document));
      return sharepointPushPlan({
        sync: access.sync,
        connection: access.connection,
        enabledCapabilities: access.enabledCapabilities,
        linkMode:
          link.type === SHAREPOINT_LINK_READ.linked ? link.link.mode : null,
      });
    });
    if (!stillCurrent()) {
      return;
    }
    if (Result.isError(planned)) {
      failed(planned.error);
      return;
    }
    if (planned.value === SHAREPOINT_PUSH_PLAN.skip) {
      return;
    }
    const pushed = await Result.tryPromise(
      async () => await push({ ...document, versionId, request }, stillCurrent),
    );
    if (!stillCurrent()) {
      return;
    }
    if (Result.isError(pushed)) {
      failed(pushed.error);
      return;
    }
    if (Result.isOk(pushed.value)) {
      const write = pushed.value.value;
      switch (write.type) {
        case SHAREPOINT_WRITE_WAIT.ended:
          if (write.outcome === SHAREPOINT_WRITE_RUN_OUTCOME.created) {
            notifyUnconfirmed();
            return;
          }
          // The newer version's own push says how the document stands.
          if (
            write.outcome === SHAREPOINT_WRITE_RUN_OUTCOME.superseded &&
            overtaken()
          ) {
            return;
          }
          onResult?.(write.outcome);
          return;
        case SHAREPOINT_WRITE_WAIT.unconfirmed:
          notifyUnconfirmed();
          return;
        case SHAREPOINT_WRITE_WAIT.left:
          return;
        default:
          write satisfies never;
          panic("Unhandled SharePoint push outcome");
      }
    }
    const refusal = pushed.value.error;
    const reaction = sharepointPushRefusal(refusal.code);
    switch (reaction) {
      case SHAREPOINT_PUSH_REFUSAL.conflict:
        stellaToast.add({
          type: "warning",
          title: t("sharepoint.conflict.refusedTitle"),
          description: t("sharepoint.conflict.changed"),
        });
        onConflict();
        return;
      case SHAREPOINT_PUSH_REFUSAL.locked:
        stellaToast.add({
          type: "warning",
          title: t("sharepoint.conflict.notSavedTitle"),
          description: t(SHAREPOINT_LOCKED_KEY),
        });
        return;
      case SHAREPOINT_PUSH_REFUSAL.failed:
        failed(refusal);
        return;
      default:
        reaction satisfies never;
        panic("Unhandled SharePoint push refusal");
    }
  };

  // Held until the push and the reads it refreshes settle.
  const pushVersion = async (options: PushVersionOptions) => {
    if (member === null) {
      return;
    }
    const owner = captureSessionQueryOwner(queryClient);
    if (
      owner?.userId !== member.id ||
      owner.organizationId !== member.activeOrganizationId
    ) {
      notSaved();
      return;
    }

    const request = preparePush(options.versionId);
    const release = holdSharepointSave(document.entityId);
    // Takes the document here, even if the editor unmounts.
    await queuePush({
      queryClient,
      owner,
      document,
      run: async (standing) =>
        await pushVersionNow({ ...options, request }, standing),
    }).finally(release);
  };

  return {
    // The push runs after the publish answers: closing the editor need not
    // wait for SharePoint.
    pushPublishedVersion: (versionId, leaveRoom) =>
      detached(
        pushVersion({
          versionId,
          onConflict: () => {
            leaveRoom();
            setConflictOpen(true);
          },
          onResult: (result) => {
            if (result === SHAREPOINT_WRITE_RUN_OUTCOME.superseded) {
              notSaved();
            }
          },
        }),
        "sharepoint.push-after-publish",
      ),
    sendCurrentVersion: (versionId) =>
      detached(
        pushVersion({
          versionId,
          onConflict: () => setConflictOpen(true),
          onResult: (result) => {
            switch (result) {
              case SHAREPOINT_WRITE_RUN_OUTCOME.pushed:
              case SHAREPOINT_WRITE_RUN_OUTCOME.inSync:
                stellaToast.add({
                  type: "success",
                  title: t("sharepoint.link.sent"),
                });
                return;
              case SHAREPOINT_WRITE_RUN_OUTCOME.superseded:
                notSaved();
                return;
              default:
                result satisfies never;
                panic("Unhandled SharePoint push result");
            }
          },
        }),
        "sharepoint.send-current-version",
      ),
    conflictPrompt: { open: conflictOpen, onOpenChange: setConflictOpen },
  };
};
