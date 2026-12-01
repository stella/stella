import { useId } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";
import { Label } from "@stll/ui/label";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";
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

/**
 * Whether AI actions run on a member's connected computer, through the
 * coding-agent subscription signed in there, when it can take them. On for
 * every organization until an administrator turns it off.
 */
export const DesktopAIActionsCard = () => {
  const t = useTranslations();
  const switchId = useId();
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
    return null;
  }
  if (settingsView.type !== "items") {
    return <QueryViewFeedback view={settingsView} />;
  }
  const preferred = settingsView.items.desktopAIActions === "preferred";

  return (
    <SettingsSection>
      <SettingsRow
        description={t("settings.organization.desktopAIActions.description")}
        title={
          <Label className="text-sm font-medium" htmlFor={switchId}>
            {t("settings.organization.desktopAIActions.title")}
          </Label>
        }
      >
        <Switch
          checked={preferred}
          disabled={!canEdit || mutation.isPending}
          disabledReason={
            canEdit
              ? t("common.saving")
              : t("settings.organization.desktopAIActions.adminOnly")
          }
          id={switchId}
          onCheckedChange={(checked) =>
            mutation.mutate(checked ? "preferred" : "off")
          }
        />
      </SettingsRow>
    </SettingsSection>
  );
};
