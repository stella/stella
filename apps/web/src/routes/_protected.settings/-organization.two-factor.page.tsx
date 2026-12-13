import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { TWO_FACTOR_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/two-factor-policy";
import type { OrganizationTwoFactorRequirement } from "@stll/api-contract/two-factor-policy";
import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  fetchOrgTwoFactorSettings,
  saveOrgTwoFactorRequirement,
  TWO_FACTOR_SETTINGS_QUERY_KEY,
} from "@/features/two-factor/two-factor-policy-api";
import { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { OrganizationTwoFactorPageShell } from "./-organization.two-factor.pending";

const REQUIRE_ROW_ID = "organization-two-factor-required";

/**
 * Organization two-factor: whether every member must set up an
 * authenticator app (SSO sign-ins count), how the members stand, and who
 * has not set it up yet. Resetting a member who lost their authenticator
 * lives on the members page.
 */
export const OrganizationTwoFactorPage = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const ids = settingsRowIds(REQUIRE_ROW_ID);

  const view = queryView(
    useQuery(
      resourceQueryOptions(
        queryOptions({
          queryKey: TWO_FACTOR_SETTINGS_QUERY_KEY,
          queryFn: async ({ signal }) =>
            await fetchOrgTwoFactorSettings(signal),
        }),
        { type: "independent" },
      ),
    ),
  );

  const saveRequirement = resourceMutation({
    mutation: "saveOrganizationTwoFactorPolicy",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (requirement: OrganizationTwoFactorRequirement) =>
      await saveOrgTwoFactorRequirement(requirement),
  });
  const save = useMutation({
    scope: { id: "settings:organization-two-factor" },
    mutationFn: saveRequirement,
    onSuccess: async ({ requirement }) => {
      stellaToast.add({
        title:
          requirement === "required"
            ? t("settings.organization.twoFactor.requiredOn")
            : t("settings.organization.twoFactor.requiredOff"),
        type: "success",
      });
      await queryClient.invalidateQueries({
        queryKey: TWO_FACTOR_SETTINGS_QUERY_KEY,
      });
    },
    onError: (error) => {
      notifyUserError(
        error,
        APIError.is(error) &&
          error.code === TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered
          ? t("settings.organization.twoFactor.enablerNotCovered")
          : t("errors.actionFailed"),
      );
    },
  });

  if (view.type !== "items") {
    return (
      <OrganizationTwoFactorPageShell>
        <QueryViewFeedback view={view} />
      </OrganizationTwoFactorPageShell>
    );
  }
  const settings = view.items;
  const required = save.isPending
    ? save.variables === "required"
    : settings.requirement === "required";

  return (
    <OrganizationTwoFactorPageShell>
      <SettingsSection>
        <SettingsRow
          description={t("settings.organization.twoFactor.requireDescription")}
          id={REQUIRE_ROW_ID}
          interaction="label"
          title={t("settings.organization.twoFactor.require")}
        >
          <Switch
            aria-describedby={ids.description}
            aria-labelledby={ids.label}
            checked={required}
            disabled={save.isPending}
            disabledReason={t("common.saving")}
            id={ids.control}
            onCheckedChange={(next) => {
              save.mutate(next ? "required" : "optional");
            }}
          />
        </SettingsRow>
        <SettingsRow
          description={t("settings.organization.twoFactor.countsDescription", {
            enrolled: settings.memberCounts.enrolled,
            ssoIdentity: settings.memberCounts.sso_identity,
            notSetUp: settings.memberCounts.not_set_up,
          })}
          title={t("common.members")}
        />
      </SettingsSection>
      {settings.memberCounts.not_set_up > 0 && (
        <SettingsSection
          description={
            settings.requirement === "required"
              ? t("settings.organization.twoFactor.notSetUpRequired")
              : t("settings.organization.twoFactor.notSetUpOptional")
          }
          title={t("settings.organization.twoFactor.notSetUpTitle")}
        >
          {settings.membersNotSetUp === null ? (
            // Past the listed maximum the API sends the count only.
            <SettingsRow
              title={t("settings.organization.twoFactor.notSetUpTooMany", {
                count: settings.memberCounts.not_set_up,
              })}
            />
          ) : (
            settings.membersNotSetUp.map((member) => (
              <SettingsRow
                description={member.email}
                key={member.memberId}
                title={member.name}
              />
            ))
          )}
        </SettingsSection>
      )}
    </OrganizationTwoFactorPageShell>
  );
};
