import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { RowsSection, ToggleRow } from "@stll/ui/rows";
import type { RowState } from "@stll/ui/rows";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { OrganizationNotificationDetailsCardPending } from "@/routes/_protected.settings/organization/-components/organization/notification-details-card.pending";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

const rowState = ({
  canEdit,
  failed,
  readOnlyReason,
  saving,
}: {
  canEdit: boolean;
  failed: Omit<Extract<RowState, { type: "error" }>, "type"> | null;
  readOnlyReason: string;
  saving: boolean;
}): RowState => {
  if (failed !== null) {
    return { type: "error", ...failed };
  }
  if (!canEdit) {
    return { type: "disabled", reason: readOnlyReason };
  }
  return saving ? { type: "pending" } : { type: "ready" };
};

/**
 * Whether notification emails and push alerts leave out what they are about,
 * for everyone in the organization. Only an admin may change it; the server
 * reads it again when each email or alert is sent.
 */
export const OrganizationNotificationDetailsCard = () => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const queryClient = useQueryClient();
  const view = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }),
    ),
  );
  const saveSetting = resourceMutation({
    mutation: "updateOrganizationSettings",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (notificationDetailsHidden: boolean) =>
      invokeCapability("organization-settings.update", async (request) =>
        unwrapApiResponse(
          await api["organization-settings"].post(
            { notificationDetailsHidden },
            request,
          ),
        ),
      ),
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId:
        "OrganizationNotificationDetailsCard.mutation.useSettingsMutation",
    },
    mutationFn: saveSetting,
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    errorToast: { title: t("errors.actionFailed") },
  });

  switch (view.type) {
    case "pending":
      return <OrganizationNotificationDetailsCardPending />;
    case "empty":
      return null;
    case "error":
    case "items":
      break;
    default:
      view satisfies never;
      return panic("Unhandled organization settings query state");
  }
  const stored =
    view.type === "items" ? view.items.notificationDetailsHidden : false;
  // While a change saves, the switch shows the value asked for.
  const hidden = mutation.isPending ? mutation.variables : stored;
  const state = rowState({
    canEdit,
    failed:
      view.type === "error"
        ? {
            message: t("errors.actionFailed"),
            recovery: {
              label: t("common.retry"),
              onRecover: () => {
                detached(
                  view.retry(),
                  "organization-notification-details.refetch",
                );
              },
            },
          }
        : null,
    readOnlyReason: t("settings.organization.desktopAIActions.adminOnly"),
    saving: mutation.isPending,
  });

  return (
    <RowsSection>
      <ToggleRow
        checked={hidden}
        description={t("settings.organization.notificationDetails.description")}
        onChange={(next) => {
          mutation.mutate(next);
        }}
        state={state}
        title={t("settings.organization.notificationDetails.title")}
      />
    </RowsSection>
  );
};
