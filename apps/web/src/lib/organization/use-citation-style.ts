import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import {
  citationStylesFor,
  NATIONAL_CITATION_STYLE,
} from "@stll/citations/citation-style";
import type {
  ActiveCitationStyles,
  CitationStyleName,
} from "@stll/citations/citation-style";

import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { optionalOrganizationSettingsOptions } from "@/queries/organization-settings";

/** The styles a person cites in, and how they change them for themselves. */
export type OwnCitationStyles = ActiveCitationStyles & {
  choose: (style: CitationStyleName) => void;
};

/**
 * The styles the person's copies cite in (`citationStylesFor`). Null for a
 * guest and while the settings are not known. A pick shows at once and is kept
 * on the server.
 */
export const useCitationStyles = (): OwnCitationStyles | null => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useMaybeAuthenticatedUser();
  const organizationId = user?.activeOrganizationId ?? null;
  const options = optionalOrganizationSettingsOptions({
    organizationId,
    userId: user?.id ?? "",
  });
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
    scope: { id: `my-citation-style:${organizationId ?? ""}` },
    mutationFn: async (style: ReleasedCitationStyleId | null) =>
      await invokeAppOnlyWrite(
        "organization-settings.my-citation-style.update",
        async () =>
          unwrapApiResponse(
            await api["organization-settings"]["my-citation-style"].post({
              style,
            }),
          ),
      ),
    meta: { showsAhead: [{ queryKey: options.queryKey, exact: true }] },
    onMutate: async (style) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      showPick(style);
    },
    onError: async (error) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "useCitationStyles:choose",
        scope: { type: "handler", handlerId: "useCitationStyles:choose" },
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
    ...citationStylesFor({
      organization: citationStyle,
      personal: myCitationStyle,
      practiceJurisdictions,
    }),
    // The national form is what a source is cited in when nothing is picked.
    choose: (style) =>
      save.mutate(style === NATIONAL_CITATION_STYLE ? null : style),
  };
};
