import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import { queryView } from "@/lib/query-view.logic";
import { optionalOrganizationSettingsOptions } from "@/queries/organization-settings";

const NO_JURISDICTIONS: readonly PracticeJurisdiction[] = [];

const useJurisdictionsOfSettings = ({
  ask,
}: {
  ask: boolean;
}): readonly PracticeJurisdiction[] => {
  const user = useMaybeAuthenticatedUser();
  const settingsView = queryView(
    useQuery({
      ...optionalOrganizationSettingsOptions({
        organizationId: user?.activeOrganizationId ?? null,
        userId: user?.id ?? "",
      }),
      ...(ask ? {} : { enabled: false }),
      retry: false,
      select: (settings) => settings.practiceJurisdictions,
    }),
  );
  switch (settingsView.type) {
    case "items":
      return settingsView.items;
    case "pending":
    case "empty":
    case "error":
      return NO_JURISDICTIONS;
    default:
      settingsView satisfies never;
      return panic("Unhandled organization settings query state");
  }
};

/**
 * The countries the reader's organization practises in, for ordering what is
 * offered. Settings that are loading, missing or failed name none, so nothing
 * waits on them; a page that shows the setting itself reads the query.
 */
export const usePracticeJurisdictions = (): readonly PracticeJurisdiction[] =>
  useJurisdictionsOfSettings({ ask: true });

/**
 * The same countries as far as the page has them already, for a control that
 * stands in many forms: it orders its list by them and never asks the server.
 */
export const useKnownPracticeJurisdictions =
  (): readonly PracticeJurisdiction[] =>
    useJurisdictionsOfSettings({ ask: false });
