import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { SettingsRow, settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";

const id = "activity-protection";
const ids = settingsRowIds(id);

export function ActivityProtection({ enabled }: { enabled: boolean }) {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const settings = organizationSettingsOptions({
    organizationId: user.activeOrganizationId,
    userId: user.id,
  });
  const save = resourceMutation({
    mutation: "updateOrganizationSettings",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (protectAiActivity: boolean) =>
      invokeCapability("organization-settings.update", async (request) =>
        unwrapApiResponse(
          await api["organization-settings"].post(
            { protectAiActivity },
            request,
          ),
        ),
      ),
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "ActivityProtection.mutation.useSettingsMutation",
    },
    mutationFn: save,
    onSuccess: (_, protectAiActivity) => {
      queryClient.setQueryData(settings.queryKey, (current) =>
        current === undefined ? current : { ...current, protectAiActivity },
      );
    },
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    errorToast: { title: t("errors.actionFailed") },
  });
  return (
    <SettingsRow
      id={id}
      interaction="label"
      title={t("settings.organization.activity.protect")}
      description={t("settings.organization.activity.protectHelp")}
    >
      <Switch
        id={ids.control}
        aria-labelledby={ids.label}
        aria-describedby={ids.description}
        checked={mutation.isPending ? mutation.variables : enabled}
        disabled={mutation.isPending}
        disabledReason={t("common.saving")}
        onCheckedChange={(next) => mutation.mutate(next)}
      />
    </SettingsRow>
  );
}
