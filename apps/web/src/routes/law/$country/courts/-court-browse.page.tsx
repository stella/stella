import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isCaseLawBrowsePeriodSplit } from "@stll/api-contract/case-law-browse-hubs";
import { createCaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";
import { Heading } from "@stll/ui/heading";

import {
  caseLawBrowseMonthLabel,
  caseLawBrowsePeriodLabel,
  type CaseLawBrowseTarget,
} from "@/features/case-law/browse-path";
import { toCaseLawCountryParam } from "@/features/case-law/case-law-jurisdiction";
import {
  decisionLinkElement,
  formatDecisionDate,
} from "@/features/case-law/components/decision-cells";
import { decisionsPageOptions } from "@/features/case-law/queries/decisions";
import { useCaseLawReadingLanguages } from "@/features/case-law/reading-languages";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { caseLawCountryName } from "@/lib/case-law-route";
import { DecisionSummary } from "@/routes/law/-components/law-summary-row";
import {
  CaseLawBrowseLink,
  CaseLawBrowsePager,
  PublicLawHubCrumbs,
  PublicLawHubHeader,
  PublicLawHubItem,
  PublicLawHubScroll,
  PublicLawHubSection,
} from "@/routes/law/-components/public-law-hub";

import { CourtBrowseShell } from "./-court-browse.pending";

const routeApi = getRouteApi("/law/$country/courts/$");

/** What a level lists below it, as its section heading names it. */
const PERIOD_HEADING_KEYS = {
  court: "workspaces.views.calendar.year",
  year: "workspaces.views.calendar.month",
  month: "caseLaw.browse.days",
  day: "caseLaw.browse.days",
} as const satisfies Record<CaseLawBrowseTarget["level"], TranslationKey>;

/** The page one period of `target`'s listing links to. */
const childTarget = (
  target: CaseLawBrowseTarget,
  value: number,
): CaseLawBrowseTarget => {
  switch (target.level) {
    case "court":
      return { level: "year", court: target.court, year: value };
    case "year":
      return {
        level: "month",
        court: target.court,
        year: target.year,
        month: value,
        page: 1,
      };
    case "month":
      return {
        level: "day",
        court: target.court,
        year: target.year,
        month: target.month,
        day: value,
        page: 1,
      };
    case "day":
      return panic("A day lists decisions, not periods");
    default:
      target satisfies never;
      return panic("Unhandled browse level");
  }
};

const NewestDecisions = ({
  court,
  scope,
}: {
  court: string;
  scope: string;
}) => {
  const t = useTranslations();
  const { data, isPending, isError } = useQuery(
    decisionsPageOptions({
      filters: {
        country: scope,
        court,
        sort: "newest",
        excerpt: DEFAULT_SEARCH_EXCERPT,
      },
      page: 1,
      readingLanguages: useCaseLawReadingLanguages(),
    }),
  );
  return (
    <section aria-busy={isPending}>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <Heading level={2} variant="section">
          {t("caseLaw.newestDecisions")}
        </Heading>
        <Link
          className="text-sm underline-offset-4 hover:underline"
          search={{ country: toCaseLawCountryParam(scope), court }}
          to="/law/cases"
        >
          {t("common.showAll")}
        </Link>
      </div>
      {isError && <p role="status">{t("common.loadFailed")}</p>}
      {data?.decisions.slice(0, 5).map((decision) => (
        <DecisionSummary
          key={decision.id}
          decision={decision}
          showCourt={false}
        />
      ))}
    </section>
  );
};

export const CourtBrowsePage = () => {
  const t = useTranslations();
  const format = useFormatter();
  const { court, page, scope } = routeApi.useLoaderData();
  const countryParam = toCaseLawCountryParam(scope);
  const country = caseLawCountryName(format, scope);
  const { target } = page;
  const period = caseLawBrowsePeriodLabel(format, target);
  const segment = target.court;

  const crumbs = [
    {
      key: "country",
      link: (
        <Link
          className="underline-offset-2 hover:underline"
          params={{ country: countryParam }}
          to="/law/$country"
        >
          {t("chat.mention.corpus.caseLaw", { country })}
        </Link>
      ),
    },
    ...(target.level === "court"
      ? []
      : [
          {
            key: "court",
            link: (
              <CaseLawBrowseLink
                countryParam={countryParam}
                target={{ level: "court", court: segment }}
              >
                {court}
              </CaseLawBrowseLink>
            ),
          },
        ]),
    ...(target.level === "month" || target.level === "day"
      ? [
          {
            key: "year",
            link: (
              <CaseLawBrowseLink
                countryParam={countryParam}
                target={{ level: "year", court: segment, year: target.year }}
              >
                {String(target.year)}
              </CaseLawBrowseLink>
            ),
          },
        ]
      : []),
    ...(target.level === "day"
      ? [
          {
            key: "month",
            link: (
              <CaseLawBrowseLink
                countryParam={countryParam}
                target={{
                  level: "month",
                  court: segment,
                  year: target.year,
                  month: target.month,
                  page: 1,
                }}
              >
                {caseLawBrowseMonthLabel(format, target.year, target.month)}
              </CaseLawBrowseLink>
            ),
          },
        ]
      : []),
  ];

  const countLabel = (count: number) =>
    isCaseLawBrowsePeriodSplit(count) || count === 0
      ? null
      : t("caseLaw.citation.decisionCount", { count });

  return (
    <PublicLawHubScroll>
      <CourtBrowseShell
        crumbs={<PublicLawHubCrumbs items={crumbs} />}
        header={
          <PublicLawHubHeader
            description={
              period === null
                ? t("caseLaw.browse.courtDescription", { court, country })
                : t("caseLaw.browse.periodDescription", {
                    court,
                    country,
                    period,
                  })
            }
            title={period === null ? court : `${court} · ${period}`}
          />
        }
      >
        {target.level === "court" && (
          <NewestDecisions court={court} scope={scope} />
        )}
        {page.kind === "periods" && target.level === "court" && (
          <section className="@container/years">
            <Heading level={2} variant="section" className="mb-2">
              {t("lawHome.decisionsByYear")}
            </Heading>
            <ul className="grid grid-cols-5 gap-x-1 gap-y-1 @lg/years:grid-cols-8 @2xl/years:grid-cols-10">
              {page.periods.map(({ value, count }) => (
                <li
                  key={value}
                  className="text-center tabular-nums [&>a]:w-full [&>a]:justify-center [&>a]:py-1"
                >
                  <CaseLawBrowseLink
                    countryParam={countryParam}
                    target={childTarget(target, value)}
                  >
                    <span className="flex flex-col items-center gap-0.5">
                      <span className="font-medium">{value}</span>
                      {countLabel(count) !== null && (
                        <span className="text-muted-foreground text-xs">
                          <span aria-hidden="true">{format.number(count)}</span>
                          <span className="sr-only">{countLabel(count)}</span>
                        </span>
                      )}
                    </span>
                  </CaseLawBrowseLink>
                </li>
              ))}
            </ul>
          </section>
        )}
        {page.kind === "periods" && target.level !== "court" && (
          <PublicLawHubSection heading={t(PERIOD_HEADING_KEYS[target.level])}>
            {page.periods.map(({ count, value }) => {
              const next = childTarget(target, value);
              return (
                <PublicLawHubItem key={value} meta={countLabel(count)}>
                  <CaseLawBrowseLink countryParam={countryParam} target={next}>
                    {caseLawBrowsePeriodLabel(format, next) ?? String(value)}
                  </CaseLawBrowseLink>
                </PublicLawHubItem>
              );
            })}
          </PublicLawHubSection>
        )}
        {page.kind !== "periods" && (
          <>
            <PublicLawHubSection heading={t("common.decisions")}>
              {page.decisions.map((decision) => (
                <PublicLawHubItem
                  key={decision.id}
                  meta={
                    decision.decisionDate === null
                      ? decision.decisionType
                      : [
                          formatDecisionDate(decision.decisionDate, format),
                          decision.decisionType,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                  }
                >
                  {decisionLinkElement({
                    children: decision.caseNumber,
                    className:
                      "inline-flex min-h-11 items-center px-2 text-sm underline-offset-2 hover:underline",
                    params: createCaseLawDecisionRouteParams({
                      caseNumber: decision.caseNumber,
                      country: decision.country,
                      court: decision.court,
                      decisionId: decision.id,
                      language: decision.language,
                      languageAlternates: decision.languageAlternates,
                      slug: decision.slug,
                    }),
                  })}
                </PublicLawHubItem>
              ))}
            </PublicLawHubSection>
            <CaseLawBrowsePager
              countryParam={countryParam}
              hasNext={page.hasNext}
              target={page.target}
            />
          </>
        )}
      </CourtBrowseShell>
    </PublicLawHubScroll>
  );
};
