import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { citationStyleFor } from "@stll/citations/citation-style";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  OrganizationCitationStyleCardFrame,
  OrganizationCitationStyleCardPending,
} from "@/features/organization/components/citation-style-card.pending";
import { CitationStyleSelect } from "@/features/organization/components/citation-style-select";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

/** The style books are cited in, for everyone in the organization. */
export const OrganizationCitationStyleCard = () => {
  const t = useTranslations();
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
      mutationFn: async (citationStyle: ReleasedCitationStyleId) =>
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
    return <QueryViewFeedback view={view} />;
  }
  return (
    <OrganizationCitationStyleCardFrame>
      <CitationStyleSelect
        disabled={!canEdit || mutation.isPending}
        disabledReason={t("errors.api.forbidden")}
        onChange={(next) => {
          mutation.mutate(next);
        }}
        // While a change saves, the select shows the style asked for.
        style={
          mutation.isPending
            ? mutation.variables
            : citationStyleFor({
                organization: view.items.citationStyle,
                // The card shows what everyone gets, not the reader's pick.
                personal: null,
                practiceJurisdictions: view.items.practiceJurisdictions,
              })
        }
      />
    </OrganizationCitationStyleCardFrame>
  );
};
