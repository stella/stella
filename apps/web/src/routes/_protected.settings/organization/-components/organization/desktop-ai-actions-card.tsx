import type { ReactNode } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";
import { settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";

import { AIFirmRule } from "./ai-firm-rule";
import {
  DESKTOP_AI_ACTIONS_ROW_ID,
  DesktopAIActionsFrame,
  DesktopAIActionsPending,
} from "./where-ai-runs-rows.pending";

/**
 * Whether AI actions run on a member's connected computer, through the
 * coding-agent subscription signed in there, when it can take them. On for
 * every organization until an administrator turns it off.
 */
export const DesktopAIActionsCard = ({
  children,
}: {
  children?: ReactNode;
}) => {
  const t = useTranslations();
  const ids = settingsRowIds(DESKTOP_AI_ACTIONS_ROW_ID);
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const settingsView = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }),
    ),
  );
  const mutation = useMutation({
    // Saves reach the server in the order they were flipped.
    scope: { id: "settings:desktop-ai-actions" },
    // A committed save refreshes the organization settings read through the
    // contract, so the switch shows what was stored.
    mutationFn: resourceMutation({
      mutation: "updateDesktopAIActions",
      queryClient,
      scope: { type: "organization" },
      // An agent must not move where its own work runs, so this write has no
      // capability.
      mutationFn: async (policy: DesktopAIActionPolicy) =>
        await invokeAppOnlyWrite(
          "organization-settings.desktop-ai-actions.update",
          async () =>
            unwrapApiResponse(
              await api["organization-settings"]["desktop-ai-actions"].post({
                policy,
              }),
            ),
        ),
    }),
    onSuccess: () => {
      stellaToast.add({
        title: t("settings.organization.desktopAIActions.updated"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"), {
        description: userErrorFromThrown(error, t("common.somethingWentWrong")),
      });
    },
  });

  if (settingsView.type === "pending") {
    return (
      <>
        <DesktopAIActionsPending />
        {children}
      </>
    );
  }
  if (settingsView.type !== "items") {
    return (
      <>
        <DesktopAIActionsFrame
          notice={<QueryViewFeedback view={settingsView} />}
        />
        {children}
      </>
    );
  }

  return (
    <AIFirmRule
      title={t("settings.organization.aiPage.runs")}
      detail={t("settings.organization.desktopAIActions.description")}
      status={
        settingsView.items.desktopAIActions === "preferred"
          ? t("settings.organization.aiPage.computers")
          : t("settings.organization.aiPage.cloud")
      }
    >
      <ul>
        <DesktopAIActionsFrame>
          <Switch
            aria-describedby={ids.description}
            aria-labelledby={ids.label}
            checked={settingsView.items.desktopAIActions === "preferred"}
            disabled={!canEdit || mutation.isPending}
            disabledReason={
              canEdit
                ? t("common.saving")
                : t("settings.organization.desktopAIActions.adminOnly")
            }
            id={ids.control}
            onCheckedChange={(checked) =>
              mutation.mutate(checked ? "preferred" : "off")
            }
          />
        </DesktopAIActionsFrame>
        {children}
      </ul>
    </AIFirmRule>
  );
};
