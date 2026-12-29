import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { Switch } from "@stll/ui/switch";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";
import {
  NOTIFICATION_DETAILS_ROW_IDS,
  OrganizationNotificationDetailsCardPending,
  OrganizationNotificationDetailsRow,
} from "@/routes/_protected.settings/organization/-components/organization/notification-details-card.pending";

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
      return <SettingsFeedbackRow view={view} />;
    case "items":
      break;
    default:
      view satisfies never;
      return panic("Unhandled organization settings query state");
  }
  const title = t("settings.organization.notificationDetails.title");
  const description = t(
    "settings.organization.notificationDetails.description",
  );
  // While a change saves, the switch shows the value asked for.
  const hidden = mutation.isPending
    ? mutation.variables
    : view.items.notificationDetailsHidden;

  return (
    <OrganizationNotificationDetailsRow
      title={
        <DottedDetail title={title} detail={description}>
          {title}
        </DottedDetail>
      }
    >
      <Switch
        aria-description={description}
        aria-labelledby={NOTIFICATION_DETAILS_ROW_IDS.label}
        checked={hidden}
        disabled={!canEdit || mutation.isPending}
        disabledReason={
          canEdit
            ? t("common.saving")
            : t("settings.organization.desktopAIActions.adminOnly")
        }
        id={NOTIFICATION_DETAILS_ROW_IDS.control}
        onCheckedChange={(next) => {
          mutation.mutate(next);
        }}
      />
    </OrganizationNotificationDetailsRow>
  );
};
