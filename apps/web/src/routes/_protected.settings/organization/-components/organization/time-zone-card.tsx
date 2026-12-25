import { useId } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import { TimeZonePicker } from "@/lib/time-zone-picker";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";
import {
  FOLLOW_JURISDICTION,
  timeZonePickerValue,
  timeZoneToSave,
} from "@/routes/_protected.settings/organization/-components/organization/time-zone-card.logic";
import {
  OrganizationTimeZoneCardPending,
  OrganizationTimeZoneRow,
} from "@/routes/_protected.settings/organization/-components/organization/time-zone-card.pending";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

export const OrganizationTimeZoneCard = () => {
  const t = useTranslations();
  const selectId = useId();
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const view = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }),
    ),
  );

  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationTimeZoneCard.mutation.useSettingsMutation",
    },
    mutationFn: resourceMutation({
      mutation: "updateOrganizationSettings",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (timeZone: string | null) =>
        unwrapApiResponse(
          await api["organization-settings"].post({ timeZone }),
        ),
    }),
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    successToast: { title: t("settings.organization.timeZone.updated") },
    errorToast: { title: t("errors.actionFailed") },
  });

  switch (view.type) {
    case "pending":
      return <OrganizationTimeZoneCardPending />;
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
  const settings = view.items;
  const selected = timeZonePickerValue(settings);

  return (
    <OrganizationTimeZoneRow>
      <TimeZonePicker
        id={selectId}
        label={t("settings.organization.timeZone.title")}
        disabled={!canEdit || mutation.isPending}
        jurisdictionCountries={settings.practiceJurisdictions.map(
          ({ countryCode }) => countryCode,
        )}
        follow={{
          value: FOLLOW_JURISDICTION,
          zone: settings.primaryJurisdictionTimeZone,
          label: t("settings.organization.timeZone.followingJurisdiction", {
            timeZone: settings.primaryJurisdictionTimeZone.replace(/_/gu, " "),
          }),
        }}
        onValueChange={(next) => {
          if (next !== selected) {
            mutation.mutate(timeZoneToSave(next));
          }
        }}
        value={selected}
      />
    </OrganizationTimeZoneRow>
  );
};
