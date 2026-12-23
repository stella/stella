import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { citationStyleFor } from "@stll/citations/citation-style";

import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { useResourceMutation } from "@/lib/workspace-realtime";

/** The style a person cites in, and how they change it for themselves. */
export type OwnCitationStyle = {
  style: ReleasedCitationStyleId;
  choose: (style: ReleasedCitationStyleId) => void;
};

/**
 * The style the person's copies cite in (`citationStyleFor`). Null while the
 * settings are not known. A pick shows at once and is kept on the server.
 */
export const useCitationStyle = (): OwnCitationStyle | null => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const options = organizationSettingsOptions({ organizationId, userId });
  const view = queryView(useQuery(options));
  const showPick = (myCitationStyle: ReleasedCitationStyleId | null) => {
    queryClient.setQueryData(options.queryKey, (settings) =>
      settings === undefined ? settings : { ...settings, myCitationStyle },
    );
  };
  const save = useResourceMutation({
    resource: {
      type: "none",
      reason: "Only the caller's own settings hold it, and they take the pick",
    },
    // Two quick picks are stored in the order they were made.
    scope: { id: `my-citation-style:${organizationId}` },
    mutationFn: async (style: ReleasedCitationStyleId) =>
      await invokeCapability(
        "organization-settings.my-citation-style.update",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"]["my-citation-style"].post(
              { style },
              request,
            ),
          ),
      ),
    onMutate: async (style) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      showPick(style);
    },
    onError: async (error) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "useCitationStyle:choose",
        scope: { type: "handler", handlerId: "useCitationStyle:choose" },
      });
      notifyUserError(error, t("errors.actionFailed"));
      await queryClient.invalidateQueries({ queryKey: options.queryKey });
    },
  });
  if (view.type !== "items") {
    return null;
  }
  const { citationStyle, myCitationStyle, practiceJurisdictions } = view.items;
  return {
    style: citationStyleFor({
      organization: citationStyle,
      personal: myCitationStyle,
      practiceJurisdictions,
    }),
    choose: (style) => save.mutate(style),
  };
};
