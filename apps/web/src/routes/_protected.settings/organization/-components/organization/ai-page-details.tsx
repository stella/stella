import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { aiConfigOptions } from "@/lib/organization/ai-config-queries";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import { SettingsDetails } from "@/routes/_protected.settings/-components/settings-fold";

import { offersAvailableSetting } from "./available-setting.logic";
import { useLocalRunApprovalCeiling } from "./local-run-approval-ceiling-card";

/**
 * The full wording behind the page's short lines, in the page's order. A
 * topic joins only with the row it explains.
 */
export const AIPageDetails = ({
  billingDrafts,
}: {
  /** Whether the page shows billing drafts. */
  billingDrafts: boolean;
}) => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  const config = queryView(
    useQuery(aiConfigOptions({ organizationId: activeOrganizationId })),
  );
  const memory = useCallerFeatureEnabled(CALLER_FEATURE.aiMemory);
  const verification =
    useCallerFeatureEnabled(CALLER_FEATURE.verification) &&
    config.type === "items" &&
    offersAvailableSetting(config.items.verificationDecisionModel);
  const localRuns = useLocalRunApprovalCeiling().status === "offered";
  return (
    <SettingsDetails
      details={[
        {
          text: t("webSearch.settings.description"),
          title: t("catalogue.toolNames.webSearch"),
        },
        {
          text: t("organization.aiInstructions.description"),
          title: t("organization.aiInstructions.title"),
        },
        {
          text: t("settings.organization.promptCaching.description"),
          title: t("settings.organization.promptCaching.title"),
        },
        ...(memory
          ? [
              {
                text: t("settings.organization.memoryExtraction.description"),
                title: t("settings.organization.memoryExtraction.title"),
              },
            ]
          : []),
        ...(verification
          ? [
              {
                text: t(
                  "settings.organization.verificationDecisionModel.description",
                ),
                title: t(
                  "settings.organization.verificationDecisionModel.section",
                ),
              },
            ]
          : []),
        {
          text: t("settings.organization.lawSuggestions.description"),
          title: t("settings.organization.lawSuggestions.title"),
        },
        {
          text: t("settings.organization.desktopAIActions.description"),
          title: t("settings.organization.desktopAIActions.title"),
        },
        ...(localRuns
          ? [
              {
                text: t("settings.organization.localRuns.description"),
                title: t("settings.organization.localRuns.title"),
              },
            ]
          : []),
        ...(billingDrafts
          ? [
              {
                text: t("settings.organization.billingDrafts.description"),
                title: t("settings.organization.billingDrafts.title"),
              },
            ]
          : []),
      ]}
    />
  );
};
