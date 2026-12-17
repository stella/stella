import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { SHAREPOINT_LINK_PUSH_RESULT } from "@stll/api-contract/sharepoint";
import { stellaToast } from "@stll/ui/toast";

import { SHAREPOINT_ACCESS } from "@/features/sharepoint/sharepoint-access.logic";
import {
  SHAREPOINT_LINK_READ,
  sharepointAccessOptions,
  type SharepointDocumentRef,
  sharepointLinkOptions,
} from "@/features/sharepoint/sharepoint-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useResourceMutation } from "@/lib/workspace-realtime";

import type { SharepointConflictPromptState } from "./sharepoint-conflict-dialog";
import {
  SHAREPOINT_LOCKED_KEY,
  SHAREPOINT_PUSH_PLAN,
  SHAREPOINT_PUSH_REFUSAL,
  sharepointPushPlan,
  sharepointPushRefusal,
} from "./sharepoint-conflict-dialog.logic";
import { holdSharepointSave } from "./sharepoint-save-underway";

export type SharepointPublishSync = {
  /**
   * Writes a version just published to the document's SharePoint file.
   * `leaveRoom` runs when SharePoint's file changed first: its version
   * replaces the published one once nobody edits the document, so the
   * editor stops editing.
   */
  pushPublishedVersion: (leaveRoom: () => void) => void;
  /**
   * Writes the document's current version on request, with the same
   * handling as after a save, and says when it landed.
   */
  sendCurrentVersion: () => void;
  /** Opened when SharePoint refused a version because its file changed. */
  conflictPrompt: SharepointConflictPromptState;
};

type PushVersionOptions = {
  onConflict: () => void;
  onResult?: (
    result: (typeof SHAREPOINT_LINK_PUSH_RESULT)[keyof typeof SHAREPOINT_LINK_PUSH_RESULT],
  ) => void;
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
  // A refusal resolves rather than rejects, so it refreshes the document
  // too: a refused push may have made SharePoint's file its current version.
  const push = useResourceMutation({
    resource: { mutation: "pushSharepointLink" },
    mutationFn: async ({ workspaceId, entityId }: SharepointDocumentRef) =>
      await invokeCapability("sharepoint.links.push", async (request) => {
        const { data, error } = await api.sharepoint
          .links({ workspaceId })({ entityId })
          .push.post(undefined, request);
        if (error) {
          return Result.err(toAPIError(error));
        }
        // The answer is the link as the push left it: a read
        // still on its way began before the write and would put the old
        // version back, so it gives way to the answer.
        const linkKey = sharepointLinkOptions({
          workspaceId,
          entityId,
        }).queryKey;
        await queryClient.cancelQueries({ queryKey: linkKey, exact: true });
        queryClient.setQueryData(
          linkKey,
          data.link === null
            ? { type: SHAREPOINT_LINK_READ.notLinked }
            : { type: SHAREPOINT_LINK_READ.linked, link: data.link },
        );
        return Result.ok(data);
      }),
  });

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

  const pushVersionNow = async ({
    onConflict,
    onResult,
  }: PushVersionOptions) => {
    if (member === null) {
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
      if (access.type !== SHAREPOINT_ACCESS.enabled) {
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
    if (Result.isError(planned)) {
      failed(planned.error);
      return;
    }
    if (planned.value === SHAREPOINT_PUSH_PLAN.skip) {
      return;
    }
    const pushed = await Result.tryPromise(
      async () => await push.mutateAsync(document),
    );
    if (Result.isError(pushed)) {
      failed(pushed.error);
      return;
    }
    if (Result.isOk(pushed.value)) {
      onResult?.(pushed.value.value.result);
      return;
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
    const release = holdSharepointSave(document.entityId);
    await pushVersionNow(options).finally(release);
  };

  return {
    // The push runs after the publish answers: closing the editor need not
    // wait for SharePoint.
    pushPublishedVersion: (leaveRoom) =>
      detached(
        pushVersion({
          onConflict: () => {
            leaveRoom();
            setConflictOpen(true);
          },
        }),
        "sharepoint.push-after-publish",
      ),
    sendCurrentVersion: () =>
      detached(
        pushVersion({
          onConflict: () => setConflictOpen(true),
          onResult: (result) => {
            switch (result) {
              case SHAREPOINT_LINK_PUSH_RESULT.pushed:
              case SHAREPOINT_LINK_PUSH_RESULT.inSync:
                stellaToast.add({
                  type: "success",
                  title: t("sharepoint.link.sent"),
                });
                return;
              case SHAREPOINT_LINK_PUSH_RESULT.superseded:
                stellaToast.add({
                  type: "warning",
                  title: t("sharepoint.conflict.notSavedTitle"),
                });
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
