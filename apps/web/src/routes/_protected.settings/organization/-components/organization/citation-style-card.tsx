import { useId } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { organizationStyleChoices } from "@stll/citations/citation-style";

import {
  CITATION_STYLE_LABEL_ID,
  OrganizationCitationStyleCardPending,
  OrganizationCitationStyleRow,
} from "@/features/organization/components/citation-style-card.pending";
import {
  CitationStyleExample,
  CitationStyleSelect,
} from "@/features/organization/components/citation-style-select";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

/** The style citations are written in, for everyone in the organization. */
export const OrganizationCitationStyleCard = () => {
  const t = useTranslations();
  const exampleId = useId();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const view = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
    ),
  );
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationCitationStyleCard.mutation.useSettingsMutation",
    },
    mutationFn: resourceMutation({
      mutation: "updateOrganizationSettings",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (citationStyle: ReleasedCitationStyleId | null) =>
        invokeCapability("organization-settings.update", async (request) =>
          unwrapApiResponse(
            await api["organization-settings"].post({ citationStyle }, request),
          ),
        ),
    }),
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    errorToast: { title: t("errors.actionFailed") },
  });

  if (view.type === "pending") {
    return <OrganizationCitationStyleCardPending />;
  }
  if (view.type !== "items") {
    return <SettingsFeedbackRow view={view} />;
  }
  const { choices, style } = organizationStyleChoices({
    // While a change saves, the select shows the style asked for.
    organization: mutation.isPending
      ? mutation.variables
      : view.items.citationStyle,
    practiceJurisdictions: view.items.practiceJurisdictions,
  });
  return (
    <OrganizationCitationStyleRow
      example={<CitationStyleExample id={exampleId} style={style} />}
    >
      <CitationStyleSelect
        choices={choices}
        disabled={!canEdit || mutation.isPending}
        disabledReason={t("errors.api.forbidden")}
        exampleId={exampleId}
        labelledBy={CITATION_STYLE_LABEL_ID}
        onChange={(next) => {
          mutation.mutate(next);
        }}
        style={style}
      />
    </OrganizationCitationStyleRow>
  );
};
