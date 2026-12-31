import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { OrganizationSsoDomainSummary } from "@stll/api-contract/sso";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";

import { SSO_SETUP_PICKER } from "@/features/sso/sso-setup-kinds";
import { useFormatter } from "@/i18n/formatting-context";

import { SsoDomains } from "./sso-domains";

type SsoOverviewProps = {
  domains: readonly OrganizationSsoDomainSummary[];
  domainsTruncated: boolean;
  onChanged: () => Promise<void>;
};

/**
 * The setup checklist before any provider is connected: verify a domain,
 * connect a provider (open once a domain is verified), test, set the rules.
 */
export const SsoOverview = ({
  domains,
  domainsTruncated,
  onChanged,
}: SsoOverviewProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const verified = domains.some((domain) => domain.status === "verified");
  const domainDetails = t(
    "settings.organization.sso.overview.domainDescription",
  );
  const providerDetails = t(
    "settings.organization.sso.overview.providerDescription",
  );
  const ruleDetails = t("settings.organization.sso.overview.rulesDescription");
  const domain = t("settings.organization.sso.overview.domainTitle");
  const provider = t("settings.organization.sso.overview.providerTitle");
  const rules = t("settings.organization.sso.overview.rulesTitle");
  const step = (number: number, title: string) => (
    <>
      <span>{format.number(number)}. </span>
      <span>{title}</span>
    </>
  );
  return (
    <>
      <SettingsSection
        title={
          <DottedDetail title={domain} detail={domainDetails}>
            {step(1, domain)}
            {verified && (
              <span className="sr-only">
                {" "}
                {t("settings.organization.sso.overview.stepDone")}
              </span>
            )}
          </DottedDetail>
        }
      >
        <SettingsPanel>
          <div className="flex flex-col gap-3">
            <p className="text-muted-foreground text-sm">
              {t("settings.organization.sso.overview.prerequisites")}
            </p>
            <SsoDomains
              domains={domains}
              domainsTruncated={domainsTruncated}
              onChanged={onChanged}
            />
          </div>
        </SettingsPanel>
      </SettingsSection>
      <SettingsSection title={t("chat.nextSteps")}>
        <SettingsRow
          title={
            <DottedDetail title={provider} detail={providerDetails}>
              {step(2, provider)}
            </DottedDetail>
          }
          description={
            domains.length > 0 && !verified
              ? t("settings.organization.sso.overview.providerLocked")
              : undefined
          }
        >
          {verified && (
            <Button
              render={
                <Link
                  search={{ setup: SSO_SETUP_PICKER }}
                  to="/settings/organization/sso"
                />
              }
            >
              {t("settings.organization.sso.overview.chooseProvider")}
            </Button>
          )}
        </SettingsRow>
        <SettingsRow
          title={step(3, t("settings.organization.sso.overview.testTitle"))}
        />
        <SettingsRow
          title={
            <DottedDetail title={rules} detail={ruleDetails}>
              {step(4, rules)}
            </DottedDetail>
          }
        />
      </SettingsSection>
    </>
  );
};
