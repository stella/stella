import { useOptimistic, useRef, useState, useTransition } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { ChevronsUpDownIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";

import { JurisdictionPicker } from "@/features/organization/components/jurisdiction-picker";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { countryName, jurisdictionChange } from "@/lib/jurisdictions";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";
import {
  OrganizationJurisdictionsCardPending,
  OrganizationJurisdictionsRow,
} from "@/routes/_protected.settings/organization/-components/organization/jurisdictions-card.pending";

export const OrganizationJurisdictionsCard = () => {
  const t = useTranslations();
  const format = useFormatter();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const settingsQuery = useQuery(
    organizationSettingsOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const settingsView = queryView(settingsQuery);
  const settings =
    settingsView.type === "items" ? settingsView.items : undefined;
  const serverSelected = settings ? settings.practiceJurisdictions : [];

  // `useOptimistic` mirrors the server value and applies the latest user
  // intent until the wrapping transition settles. When the mutation
  // rejects (or the request unmounts), React automatically reverts the
  // optimistic value back to the passthrough server state — no manual
  // rollback needed.
  const [optimisticSelected, applyOptimisticSelection] = useOptimistic(
    serverSelected,
    (_current, next: PracticeJurisdiction[]) => next,
  );
  const [immediateSelected, setImmediateSelected] = useState<
    PracticeJurisdiction[] | null
  >(null);
  const selectionGenerationRef = useRef(0);
  const selected = immediateSelected ?? optimisticSelected;
  const [, startSelectionTransition] = useTransition();

  const saveJurisdictions = resourceMutation({
    mutation: "updatePracticeJurisdictions",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (change: ReturnType<typeof jurisdictionChange>) =>
      unwrapApiResponse(
        await api["organization-settings"]["practice-jurisdictions"].post(
          change,
        ),
      ),
  });
  const updateMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId:
        "OrganizationJurisdictionsCard.updateMutation.useSettingsMutation",
    },
    mutationFn: saveJurisdictions,
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    errorToast: { title: t("errors.actionFailed") },
  });

  if (settingsView.type === "pending") {
    return <OrganizationJurisdictionsCardPending />;
  }
  if (settingsView.type !== "items") {
    return <SettingsFeedbackRow view={settingsView} />;
  }

  const title = t("settings.organization.practiceCountries");
  const description = t("settings.organization.practiceCountriesDetail");
  // The primary country leads, as the row's line says.
  const names = [
    ...selected.filter(({ isPrimary }) => isPrimary),
    ...selected.filter(({ isPrimary }) => !isPrimary),
  ].map(({ countryCode }) => countryName(countryCode, format.displayName));
  const chosen = format.list(names);
  const summary =
    names.length > 2
      ? t("settings.organization.moreCountries", {
          countries: format.list(names.slice(0, 2)),
          count: format.number(names.length - 2),
        })
      : chosen;
  return (
    <>
      <SettingsFeedbackRow view={settingsView} />
      <OrganizationJurisdictionsRow
        title={
          <DottedDetail title={title} detail={description}>
            {title}
          </DottedDetail>
        }
      >
        <Popover>
          <PopoverTrigger
            appearance="field"
            className="w-60 max-sm:w-fit max-sm:max-w-44 max-sm:min-w-0"
            aria-label={`${title}: ${chosen === "" ? t("common.none") : chosen}`}
          >
            <TruncatedText className="min-w-0 flex-1">
              {summary === "" ? t("common.none") : summary}
            </TruncatedText>
            <ChevronsUpDownIcon className="-me-1" />
          </PopoverTrigger>
          <PopoverPopup align="end" className="w-80">
            <JurisdictionPicker
              surface="popup"
              disabled={!canEdit}
              disabledReason={t("errors.api.forbidden")}
              onChange={(next) => {
                const generation = selectionGenerationRef.current + 1;
                selectionGenerationRef.current = generation;
                const change = jurisdictionChange({ from: selected, to: next });
                setImmediateSelected(next);
                startSelectionTransition(async () => {
                  applyOptimisticSelection(next);
                  // The error toast is surfaced via the mutation's `onError`.
                  // Settling as a Result lets the transition resolve, and React
                  // reverts `optimisticSelected` to the server value.
                  const result = await Result.tryPromise({
                    try: async () => await updateMutation.mutateAsync(change),
                    catch: (error) => error,
                  });
                  result.unwrapOr(undefined);
                  if (selectionGenerationRef.current === generation) {
                    setImmediateSelected(null);
                  }
                });
              }}
              selected={selected}
            />
          </PopoverPopup>
        </Popover>
      </OrganizationJurisdictionsRow>
    </>
  );
};
