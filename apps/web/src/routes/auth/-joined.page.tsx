import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Heading } from "@stll/ui/heading";
import { IconRow } from "@stll/ui/icon-row";
import { CpuIcon, GlobeIcon } from "@stll/ui/icons";
import { ListItemDescription, ListItemMedia } from "@stll/ui/list";

import { hasLawOf } from "@/components/setup/country-sources.logic";
import { DownloadStep } from "@/components/setup/download-step";
import { AppScene } from "@/components/setup/onboarding-scenes";
import type { OnboardingApp } from "@/components/setup/onboarding-scenes";
import { StellaWordmark } from "@/components/stella-wordmark";
import { ThemeLanguagePicker } from "@/components/theme-language-picker";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { countryName } from "@/lib/jurisdictions";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { organizationSettingsOptions } from "@/queries/organization-settings";

import { JoinedShell } from "./-joined.pending";

const routeApi = getRouteApi("/auth/joined");

/** The end of setup for a colleague: what the firm has set up, shown and not
 *  asked, then what is their own. */
export const JoinedPage = () => {
  const navigate = routeApi.useNavigate();
  const member = useJoinedMember();
  const [pointedApp, setPointedApp] = useState<OnboardingApp>("desktop");
  return (
    <JoinedShell
      picker={<ThemeLanguagePicker />}
      picture={<AppScene app={pointedApp} />}
      wordmark={StellaWordmark}
    >
      <DownloadStep
        member={member}
        onNext={() => {
          detached(
            navigate({ to: "/workspaces", replace: true }),
            "joined.open-matters",
          );
        }}
        onPoint={setPointedApp}
      >
        <FirmSettings />
      </DownloadStep>
    </JoinedShell>
  );
};

const useJoinedMember = () =>
  routeApi.useRouteContext({
    select: ({ organizationId, userId }) => ({ organizationId, userId }),
  });

/** Only what the firm has set up: what it has not is left out, and so is a
 *  country whose law stella does not have. */
const FirmSettings = () => {
  const t = useTranslations("onboarding");
  const format = useFormatter();
  const caller = useJoinedMember();
  const settings = queryView(useQuery(organizationSettingsOptions(caller)));
  useQueryViewError(settings, "JoinedPage:settings");
  const ai = queryView(useQuery(aiAvailabilityOptions(caller)));
  useQueryViewError(ai, "JoinedPage:ai");

  const countries =
    settings.type === "items"
      ? settings.items.practiceJurisdictions
          .filter(({ countryCode }) => hasLawOf(countryCode))
          .map(({ countryCode }) =>
            countryName(countryCode, format.displayName),
          )
      : [];
  const hasAI =
    ai.type === "items" && ai.items.available && ai.items.orgConfigured;
  if (countries.length === 0 && !hasAI) {
    return null;
  }
  return (
    <section className="mt-6 flex flex-col gap-2">
      <Heading level={2} tone="muted" variant="note">
        {t("firmSettings")}
      </Heading>
      <div className="bg-card divide-y overflow-hidden rounded-xl border">
        {countries.length === 0 ? null : (
          <IconRow
            actions={null}
            media={
              <ListItemMedia>
                <GlobeIcon />
              </ListItemMedia>
            }
            title={t("stepCountries")}
          >
            <ListItemDescription variant="paragraph">
              {t("firmCountries", {
                count: countries.length,
                countries: format.list(countries),
              })}
            </ListItemDescription>
          </IconRow>
        )}
        {hasAI ? (
          <IconRow
            actions={null}
            media={
              <ListItemMedia>
                <CpuIcon />
              </ListItemMedia>
            }
            title={t("stepAi")}
          >
            <ListItemDescription variant="paragraph">
              {t("firmAi")}
            </ListItemDescription>
          </IconRow>
        ) : null}
      </div>
    </section>
  );
};
