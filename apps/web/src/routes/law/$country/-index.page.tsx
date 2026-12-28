import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { foldSearchMatchText } from "@stll/text-normalize";
import { Heading } from "@stll/ui/heading";
import { Input } from "@stll/ui/input";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { toCaseLawCountryParam } from "@/features/case-law/case-law-jurisdiction";
import { latestDecisionsOptions } from "@/features/case-law/queries/decisions";
import { useCaseLawReadingLanguages } from "@/features/case-law/reading-languages";
import { useFormatter } from "@/i18n/formatting-context";
import { caseLawCountryName } from "@/lib/case-law-route";
import { isPublicStatutePageCountry } from "@/lib/statutes/statute-route";
import { DecisionSummary } from "@/routes/law/-components/law-summary-row";
import {
  CaseLawBrowseLink,
  PublicLawHubHeader,
  PublicLawHubItem,
  PublicLawHubScroll,
  PublicLawHubSection,
} from "@/routes/law/-components/public-law-hub";

import { JurisdictionHubShell } from "./-index.pending";

const routeApi = getRouteApi("/law/$country/");
const SEARCH_THRESHOLD = 15;
const fold = (text: string) => foldSearchMatchText(text).trim();

export const JurisdictionHubPage = () => {
  const scope = routeApi.useLoaderData({ select: (data) => data.scope });
  return <CourtDirectory key={scope} />;
};

const CourtDirectory = () => {
  const { courts, scope } = routeApi.useLoaderData();
  const t = useTranslations();
  const format = useFormatter();
  const countryParam = toCaseLawCountryParam(scope);
  const country = caseLawCountryName(format, scope);
  const { data, isError } = useQuery(
    latestDecisionsOptions(scope, useCaseLawReadingLanguages()),
  );
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const match = fold(query);
  const visible = courts.filter((court) => fold(court.name).includes(match));
  const newest = new Map(
    data?.courts.map((group) => [group.court, group.decisions[0]] as const),
  );
  const featured = visible.flatMap((court) => {
    const decision = newest.get(court.name);
    return decision === undefined ? [] : [{ ...court, decision }];
  });

  const searchLabel = t("lawHome.findCourt");
  return (
    <PublicLawHubScroll>
      <JurisdictionHubShell
        header={
          <PublicLawHubHeader
            title={t("lawHome.courtsIn", { country })}
            description={t("caseLaw.browse.jurisdictionDescription", {
              country,
            })}
          />
        }
      >
        {courts.length > SEARCH_THRESHOLD && (
          <Input
            ref={field}
            type="search"
            className="min-h-11 w-full"
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        )}
        {match.length === 0 && isError && !data && (
          <p role="status" className="text-muted-foreground text-sm">
            {t("caseLaw.newestDecisions")} · {t("common.loadFailed")}
          </p>
        )}
        {match.length === 0 && featured.length > 0 && (
          <ul className="flex flex-col gap-2">
            {featured.map(({ name, segment, decision }) => (
              <li key={segment} className="min-w-0">
                <Heading level={2} variant="section">
                  <CaseLawBrowseLink
                    prominent
                    countryParam={countryParam}
                    target={{ level: "court", court: segment }}
                  >
                    {name}
                  </CaseLawBrowseLink>
                </Heading>
                <DecisionSummary decision={decision} showCourt={false} />
              </li>
            ))}
          </ul>
        )}
        {visible.length > 0 && (
          <PublicLawHubSection
            key={match}
            heading={
              match.length === 0 && featured.length > 0
                ? t("statutes.citingDecisionsCourtPlaceholder")
                : undefined
            }
          >
            {visible.map(({ name, segment }) => (
              <PublicLawHubItem key={segment}>
                <CaseLawBrowseLink
                  countryParam={countryParam}
                  target={{ level: "court", court: segment }}
                >
                  {name}
                </CaseLawBrowseLink>
              </PublicLawHubItem>
            ))}
          </PublicLawHubSection>
        )}
        {visible.length === 0 && (
          <CollectionEmpty
            layout="inline"
            filters={null}
            elsewhere={null}
            noRecords={t("common.noResults")}
            search={{
              query: toSearchQuery(query),
              field,
              onClear: () => setQuery(""),
            }}
          />
        )}
        <nav className="flex flex-wrap gap-x-6 text-sm">
          <Link
            className="inline-flex min-h-11 items-center underline-offset-4 hover:underline"
            search={{ country: countryParam }}
            to="/law"
          >
            {t("lawHome.searchLabel")}
          </Link>
          {isPublicStatutePageCountry(countryParam) && (
            <Link
              className="inline-flex min-h-11 items-center underline-offset-4 hover:underline"
              params={{ country: countryParam }}
              to="/law/$country/statutes"
            >
              {t("statutes.title")}
            </Link>
          )}
        </nav>
      </JurisdictionHubShell>
    </PublicLawHubScroll>
  );
};
