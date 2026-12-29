import { useId } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { TimeZonePicker } from "@/lib/time-zone-picker";
import { timeZoneCity } from "@/lib/time-zone-picker.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import {
  FOLLOW_JURISDICTION,
  timeZonePickerValue,
  timeZoneToSave,
} from "@/routes/_protected.settings/organization/-components/organization/time-zone-card.logic";
import {
  OrganizationTimeZoneCardPending,
  OrganizationTimeZoneRow,
} from "@/routes/_protected.settings/organization/-components/organization/time-zone-card.pending";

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
      // `OrganizationJurisdictionsCard` leads the section, reads the same
      // query and carries its one failure line.
      return null;
    case "items":
      break;
    default:
      view satisfies never;
      return panic("Unhandled organization settings query state");
  }
  const settings = view.items;
  const title = t("settings.organization.timeZone.title");
  const description = t("settings.organization.timeZone.detail");
  const selected = timeZonePickerValue(settings);

  const automatic = settings.primaryJurisdictionTimeZone;
  const needsZone = selected === FOLLOW_JURISDICTION && automatic === "UTC";
  return (
    <OrganizationTimeZoneRow
      hint={
        needsZone ? (
          <span className="inline-flex items-center gap-2">
            <span
              className="bg-warning size-1.5 shrink-0 rounded-full"
              aria-hidden="true"
            />
            {t("settings.organization.timeZone.untilChosen")}
          </span>
        ) : undefined
      }
      title={
        <DottedDetail title={title} detail={description}>
          {title}
        </DottedDetail>
      }
    >
      <TimeZonePicker
        variant="row"
        id={selectId}
        label={title}
        disabled={!canEdit || mutation.isPending}
        jurisdictionCountries={settings.practiceJurisdictions.map(
          ({ countryCode }) => countryCode,
        )}
        follow={{
          value: FOLLOW_JURISDICTION,
          zone: automatic,
          trigger: needsZone
            ? t("settings.organization.timeZone.choose")
            : undefined,
          label:
            automatic === "UTC"
              ? t("settings.organization.timeZone.followJurisdiction")
              : t("settings.organization.timeZone.followingJurisdiction", {
                  timeZone: timeZoneCity(
                    automatic,
                    t("settings.organization.timeZone.prague"),
                  ),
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
