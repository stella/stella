import { useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { lateStoredCount } from "@stll/api-contract/case-law-coverage";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { maxOf } from "@stll/collections";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Heading } from "@stll/ui/heading";
import { ChevronRightIcon } from "@stll/ui/icons";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TableBody, TableCell, TableHead, TableRow } from "@stll/ui/table";
import { cn } from "@stll/ui/utils";

import {
  caseLawCoverageAnchor,
  toCaseLawCountryParam,
} from "@/features/case-law/case-law-jurisdiction";
import {
  caseLawSourceQualifiers,
  isRegularlyCheckedSource,
} from "@/features/case-law/case-law-source-label.logic";
import { CaseLawSourceHealthSignal } from "@/features/case-law/components/case-law-health-signal";
import { caseLawCompletenessPercent } from "@/features/case-law/coverage-completeness";
import { caseLawCoverageOptions } from "@/features/case-law/queries/decisions";
import {
  useFormatter,
  useFormattingLocale,
  useRelativeTime,
} from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { caseLawCountryName } from "@/lib/case-law-route";
import { detached } from "@/lib/detached";
import { parseDeterministicDate } from "@/lib/deterministic-date";
import {
  CALENDAR_DATE_FORMAT,
  MEDIUM_DATE_SHORT_TIME_FORMAT,
  UTC_CALENDAR_DATE_FORMAT,
} from "@/lib/relative-time";
import {
  COUNTRY_NAVIGATION_HEIGHT,
  CountryCard,
  CoverageTable,
  SOURCE_COLUMN_COUNT,
  SOURCE_COLUMNS,
  SourcesTableHeadFace,
  TableColumns,
} from "@/routes/law/-law-coverage/coverage-country.pending";
import {
  CASE_LAW_COVERAGE_AVAILABILITY_LABEL_KEYS,
  CASE_LAW_COVERAGE_AVAILABILITY_TONES,
  type CaseLawCoverageCountry,
  type CaseLawCoverageResponse,
  type CaseLawCoverageSource,
  type CaseLawMeasuredCompleteness,
  type CaseLawSourceCompleteness,
  orderCoverageCountriesByName,
} from "@/routes/law/-law-coverage/coverage.logic";
import {
  CaseLawCoveragePending,
  COUNTRY_NAVIGATION_ITEM_CLASS_NAME,
  CoverageCountryNavigation,
  CoverageGeneratedAt,
  CoverageHeading,
  CoverageHero,
  CoverageIngestionStatus,
  CoverageLayout,
  CoverageLegend,
  CoverageLegendRow,
  HeaderFigure,
} from "@/routes/law/-law-coverage/coverage.pending";

/** Where a figure stands that the corpus states no number for. */
const NO_VALUE = "—";

const useCoverageJurisdictionName = () => {
  const format = useFormatter();
  const t = useTranslations("caseLaw.coverage");
  const councilOfEuropeName = t("councilOfEurope");
  return (jurisdiction: CaseLawJurisdiction) =>
    caseLawCountryName(format, jurisdiction, councilOfEuropeName);
};

const PERCENT_FORMAT = {
  style: "percent",
} as const satisfies Intl.NumberFormatOptions;

/** A year is an identifier, not a quantity: 2026, never 2,026. */
const YEAR_FORMAT = {
  useGrouping: false,
} as const satisfies Intl.NumberFormatOptions;

/**
 * Signed, so the column reads as a delta rather than as a second total; a
 * quiet week shows a plain 0 rather than "+0".
 */
const DELTA_FORMAT = {
  signDisplay: "exceptZero",
} as const satisfies Intl.NumberFormatOptions;

// A callback ref publishes geometry before country refs perform their hash scroll.
const measureCountryNavigation = (node: HTMLElement | null) => {
  if (node === null) {
    return undefined;
  }
  const container = node.parentElement;
  if (container === null) {
    panic("Country navigation requires a coverage container");
  }
  const measure = () => {
    container.style.setProperty(
      COUNTRY_NAVIGATION_HEIGHT,
      `${node.getBoundingClientRect().height}px`,
    );
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(node);
  return () => {
    observer.disconnect();
    container.style.removeProperty(COUNTRY_NAVIGATION_HEIGHT);
  };
};

/**
 * The /law/coverage page: the figures once they arrive, the pending shell
 * until then, and "unavailable" when the read failed with nothing on hand.
 */
export const CaseLawCoverage = () => {
  const t = useTranslations();
  const { data, isError } = useQuery(caseLawCoverageOptions());

  // Figures already on hand outrank a failed refetch: the query keeps its
  // data when a background read fails, and a page that had the numbers must
  // not swap them for "unavailable" because a later read did not answer.
  if (data !== undefined) {
    return <CaseLawCoveragePage coverage={data} />;
  }
  if (isError) {
    return (
      <CaseLawCoveragePage
        coverage={{ message: t("caseLaw.coverage.unavailable") }}
      />
    );
  }
  return <CaseLawCoveragePending />;
};

/**
 * What the corpus holds, country by country and source by source.
 *
 * The page keeps the two populations apart everywhere it prints them: what a
 * search can find, and what is held. Summing them would count a searchable
 * decision twice and imply that a country still in preparation can be
 * searched, so they are never one figure.
 */
export const CaseLawCoveragePage = ({
  coverage,
}: {
  coverage: CaseLawCoverageResponse;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const jurisdictionName = useCoverageJurisdictionName();
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const [collapsed, setCollapsed] = useState<ReadonlySet<CaseLawJurisdiction>>(
    new Set(),
  );
  const expandCountry = (country: CaseLawJurisdiction) => {
    setCollapsed((previous) => {
      if (!previous.has(country)) {
        return previous;
      }
      const next = new Set(previous);
      next.delete(country);
      return next;
    });
  };

  // Not a discriminated union: the endpoint answers either the figures or a
  // message saying it cannot state them.
  if (!("countries" in coverage)) {
    return (
      <CoverageLayout>
        <CoverageHeading title={t("caseLaw.coverage.title")} />
        <p className="text-muted-foreground text-sm">
          {t("caseLaw.coverage.unavailable")}
        </p>
      </CoverageLayout>
    );
  }

  const countries = orderCoverageCountriesByName({
    countries: coverage.countries,
    locale,
    nameOf: ({ country }) => jurisdictionName(country),
  });

  const tracked = countries
    .flatMap((country) => country.sources)
    .filter(isRegularlyCheckedSource);

  return (
    <CoverageLayout>
      <CoverageHeading title={t("caseLaw.coverage.title")}>
        <CoverageGeneratedAt>
          {t("caseLaw.coverage.generatedAt", {
            date: observedInstant(coverage.generatedAt, format),
          })}
        </CoverageGeneratedAt>
      </CoverageHeading>

      <CoverageHero
        headline={
          coverage.totals.searchable === null
            ? NO_VALUE
            : format.number(coverage.totals.searchable)
        }
        scope={t("caseLaw.coverage.decisionsAcross", {
          count: countries.filter(
            (country) => country.availability === "searchable",
          ).length,
        })}
        figures={
          <>
            <HeaderFigure label={t("caseLaw.corpusStatus.newLast7Days")}>
              <Delta value={coverage.totals.addedLastWeek} />
            </HeaderFigure>
            {tracked.length > 0 && (
              <HeaderFigure label={t("caseLaw.coverage.sourcesCurrent")}>
                {t("common.stepProgress", {
                  current: format.number(
                    tracked.filter(({ health }) => health.state === "current")
                      .length,
                  ),
                  total: format.number(tracked.length),
                })}
              </HeaderFigure>
            )}
          </>
        }
        legend={<CoverageLegendValues countries={coverage.countries} />}
      />

      {coverage.ingestionRun.state === "not-running" && (
        <CoverageIngestionStatus>
          {coverage.ingestionRun.lastEventAt === null
            ? t("caseLaw.coverage.ingestionNotRunning")
            : t("caseLaw.coverage.ingestionNotRunningSince", {
                date: observedDate(coverage.ingestionRun.lastEventAt, format),
              })}
        </CoverageIngestionStatus>
      )}

      <CoverageCountryNavigation
        ref={measureCountryNavigation}
        label={t("caseLaw.coverage.countryNavigation")}
        phone={
          <Select<string>
            onValueChange={(anchor) => {
              const country = countries.find(
                (candidate) =>
                  caseLawCoverageAnchor(candidate.country) === anchor,
              );
              if (country === undefined) {
                return;
              }
              expandCountry(country.country);
              detached(
                navigate({
                  to: "/law/coverage",
                  hash: caseLawCoverageAnchor(country.country),
                }),
                "law-coverage.navigate-country",
              );
            }}
            value={
              countries.some(
                (country) => caseLawCoverageAnchor(country.country) === hash,
              )
                ? hash
                : null
            }
          >
            <SelectTrigger
              aria-label={t("caseLaw.coverage.countryNavigation")}
              className="min-h-11 w-full sm:hidden"
            >
              <SelectValue
                placeholder={t("caseLaw.coverage.countryNavigation")}
              />
            </SelectTrigger>
            <SelectPopup>
              {countries.map((country) => (
                <SelectItem
                  key={country.country}
                  value={caseLawCoverageAnchor(country.country)}
                >
                  {jurisdictionName(country.country)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
        links={countries.map((country) => (
          <Link
            className={cn(
              COUNTRY_NAVIGATION_ITEM_CLASS_NAME,
              "hover:bg-muted focus-visible:ring-ring focus-visible:ring-2",
            )}
            hash={caseLawCoverageAnchor(country.country)}
            key={country.country}
            onClick={() => expandCountry(country.country)}
            to="/law/coverage"
          >
            {jurisdictionName(country.country)}
          </Link>
        ))}
      />
      {countries.map((country) => (
        <CountrySection
          country={country}
          expanded={!collapsed.has(country.country)}
          onExpand={expandCountry}
          onToggle={() =>
            setCollapsed((previous) => {
              const next = new Set(previous);
              if (next.has(country.country)) {
                next.delete(country.country);
              } else {
                next.add(country.country);
              }
              return next;
            })
          }
          key={country.country}
        />
      ))}
    </CoverageLayout>
  );
};

const COLOR_BY_JURISDICTION = {
  AUT: "var(--chart-1)",
  BRA: "var(--chart-2)",
  COE: "var(--chart-1)",
  CZE: "var(--chart-2)",
  ESP: "var(--chart-4)",
  EU: "var(--chart-3)",
  GBR: "var(--chart-4)",
  HUN: "var(--chart-5)",
  ITA: "var(--chart-3)",
  POL: "var(--chart-6)",
  SVK: "var(--chart-7)",
  USA: "var(--chart-8)",
} as const satisfies Record<CaseLawJurisdiction, string>;

/**
 * A country's name as the way into its case list, where a search can reach
 * it; a country in preparation has no list to open, so its name stays text.
 */
const CountryLink = ({
  children,
  country,
}: {
  /** The name alone: a string, so returning it as is returns no promise. */
  children: string;
  country: CaseLawCoverageCountry;
}) => {
  if (country.availability !== "searchable") {
    return children;
  }
  return (
    <Link
      className="decoration-border underline underline-offset-2 hover:decoration-current"
      search={{ country: toCaseLawCountryParam(country.country) }}
      to="/law/cases"
    >
      {children}
    </Link>
  );
};

const CoverageLegendValues = ({
  countries,
}: {
  countries: readonly CaseLawCoverageCountry[];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const jurisdictionName = useCoverageJurisdictionName();
  const count = (country: CaseLawCoverageCountry) =>
    country.availability === "searchable" ? country.searchable : 0;
  const ordered = countries.toSorted((a, b) => count(b) - count(a));
  const maximum = maxOf([1, ...ordered.map(count)]);
  return (
    <CoverageLegend>
      {ordered.map((country) => (
        <CoverageLegendRow
          key={country.country}
          name={
            <CountryLink country={country}>
              {jurisdictionName(country.country)}
            </CountryLink>
          }
          value={
            country.availability === "searchable"
              ? format.number(country.searchable)
              : t("caseLaw.coverage.inPreparation")
          }
          bar={
            <span
              className="block h-full rounded-full"
              style={{
                width: `${(count(country) / maximum) * 100}%`,
                backgroundColor: COLOR_BY_JURISDICTION[country.country],
              }}
            />
          }
        />
      ))}
    </CoverageLegend>
  );
};

/**
 * A week's arrivals. A quiet week is a fact and stays on the row, receding
 * rather than competing with the rows that moved; a week the read did not
 * answer for is not a fact, and prints as none.
 */
const Delta = ({ value }: { value: number | null }) => {
  const format = useFormatter();

  if (value === null) {
    return <span className="text-muted-foreground">{NO_VALUE}</span>;
  }
  return (
    <span
      className={cn("tabular-nums", value === 0 && "text-muted-foreground")}
    >
      {format.number(value, DELTA_FORMAT)}
    </span>
  );
};

/**
 * A source's freshness. A fixed snapshot states the day it was taken beside
 * its status: that day, not the last run, is how current it can ever be.
 */
const SourceHealth = ({ source }: { source: CaseLawCoverageSource }) => {
  const format = useFormatter();
  const { edition } = source;

  switch (edition.type) {
    case "live":
      return (
        <CaseLawSourceHealthSignal className="text-sm" health={source.health} />
      );
    case "snapshot": {
      const taken = parseDeterministicDate(edition.snapshotDate);
      return (
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <CaseLawSourceHealthSignal
            className="text-sm"
            health={source.health}
          />
          <time
            className="text-muted-foreground text-xs"
            dateTime={edition.snapshotDate}
          >
            {taken === null
              ? edition.snapshotDate
              : format.dateTime(taken, UTC_CALENDAR_DATE_FORMAT)}
          </time>
        </span>
      );
    }
    default:
      edition satisfies never;
      return panic("Unhandled case-law source edition");
  }
};

type CountrySectionProps = {
  country: CaseLawCoverageCountry;
  expanded: boolean;
  onExpand: (country: CaseLawJurisdiction) => void;
  onToggle: () => void;
};
const CountrySection = ({
  country,
  expanded,
  onExpand,
  onToggle,
}: CountrySectionProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const jurisdictionName = useCoverageJurisdictionName();
  const headingId = useId();
  const contentId = useId();
  const anchor = caseLawCoverageAnchor(country.country);
  const isTarget = useLocation({ select: ({ hash }) => hash === anchor });
  // The figures arrive after the navigation, so the router's own hash scroll
  // finds no section yet: the section a link named brings itself into view
  // when it mounts. Stable per target, so a background refetch that
  // re-renders the page does not pull the reader back.
  const scrollIntoViewOnArrival = (node: HTMLElement | null) => {
    if (isTarget && node !== null) {
      onExpand(country.country);
      node.scrollIntoView({ block: "start" });
    }
  };

  return (
    <CountryCard
      anchor={anchor}
      expanded={expanded}
      contentId={contentId}
      ref={scrollIntoViewOnArrival}
      header={
        <>
          <Button
            aria-controls={contentId}
            aria-expanded={expanded}
            aria-labelledby={headingId}
            onClick={onToggle}
            tooltip={jurisdictionName(country.country)}
            size="icon"
            variant="ghost"
          >
            <DirectionalIcon
              icon={ChevronRightIcon}
              flip={!expanded}
              className={cn(expanded && "rotate-90")}
            />
          </Button>
          <Heading level={2} variant="section" id={headingId}>
            <CountryLink country={country}>
              {jurisdictionName(country.country)}
            </CountryLink>
          </Heading>
          {country.availability !== "searchable" && (
            <ReviewStatusBadge
              tone={CASE_LAW_COVERAGE_AVAILABILITY_TONES[country.availability]}
            >
              {t(
                CASE_LAW_COVERAGE_AVAILABILITY_LABEL_KEYS[country.availability],
              )}
            </ReviewStatusBadge>
          )}
          {country.availability === "searchable" && (
            <HeaderFigure label={t("caseLaw.coverage.searchable")}>
              <span className="tabular-nums">
                {format.number(country.searchable)}
              </span>
            </HeaderFigure>
          )}
          {country.availability === "searchable" && (
            <DecisionYearsFigure
              from={country.decisionYearFrom}
              to={country.decisionYearTo}
            />
          )}
          <CountryFreshness country={country} />
        </>
      }
      headingId={headingId}
    >
      <SourcesTable sources={country.sources} />
    </CountryCard>
  );
};

/**
 * The country's headline as the API states it, the same one the search
 * badge states: when its case law last changed (the newest sync among the
 * sources expected to update) and how many of those sources are behind. Each
 * source's own time stays in its row.
 */
const CountryFreshness = ({
  country,
}: {
  country: Pick<
    CaseLawCoverageCountry,
    "health" | "latestSourceSyncAt" | "sourcesBehind"
  >;
}) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  // Only a country that has a source expected to update states this: none
  // behind and not current means none is expected (a fixed release, a source
  // switched off or no source at all), and each row states its own state.
  if (country.sourcesBehind === 0 && country.health !== "current") {
    return null;
  }
  // The country's newest sync leads, as in the header badge, so it never
  // reads as the time of the sources the count names after it.
  return (
    <span className="text-muted-foreground basis-full text-sm sm:ms-auto sm:basis-auto">
      {country.latestSourceSyncAt !== null && (
        <>
          {t("caseLaw.coverage.syncedAt", {
            time: relativeTime(country.latestSourceSyncAt),
          })}
          {" · "}
        </>
      )}
      {country.sourcesBehind === 0
        ? t("caseLaw.coverage.allCurrent")
        : t("caseLaw.coverage.sourceExceptions", {
            count: country.sourcesBehind,
          })}
    </span>
  );
};

/** The span the index covers, omitted where the index states no year at all. */
const DecisionYearsFigure = ({
  from,
  to,
}: {
  from: number | null;
  to: number | null;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  if (from === null || to === null) {
    return null;
  }
  const fromYear = format.number(from, YEAR_FORMAT);
  const toYear = format.number(to, YEAR_FORMAT);

  return (
    <HeaderFigure label={t("caseLaw.coverage.decisionYears")}>
      <bdi className="tabular-nums">
        {from === to ? fromYear : `${fromYear}–${toYear}`}
      </bdi>
    </HeaderFigure>
  );
};

/** The sources table's header with the completeness column's explanation. */
const SourcesTableHead = () => {
  const t = useTranslations();

  return (
    <SourcesTableHeadFace
      labels={{
        source: t("common.source"),
        decisions: t("common.decisions"),
        newLastWeek: t("caseLaw.corpusStatus.newLast7Days"),
        completeness: (
          <DottedDetail
            detail={t("caseLaw.coverage.completenessHelp")}
            title={t("caseLaw.coverage.completeness")}
          >
            {t("caseLaw.coverage.completeness")}
          </DottedDetail>
        ),
      }}
    />
  );
};

const SourcesTable = ({
  sources,
}: {
  sources: readonly CaseLawCoverageSource[];
}) => {
  const t = useTranslations();
  const qualifiers = caseLawSourceQualifiers(sources);

  return (
    // No heading above it, so the table names itself for a screen reader.
    <CoverageTable aria-label={t("common.source")}>
      <TableColumns columns={SOURCE_COLUMNS} />
      <SourcesTableHead />
      {sources.map((source) => (
        <SourceRows
          key={source.adapterKey}
          qualifier={qualifiers.get(source.adapterKey) ?? null}
          source={source}
        />
      ))}
    </CoverageTable>
  );
};

const SourceRows = ({
  qualifier,
  source,
}: {
  /** What tells this source apart from a sibling of the same name. */
  qualifier: string | null;
  source: CaseLawCoverageSource;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [expanded, setExpanded] = useState(false);
  const courtsId = useId();
  const toggleId = useId();
  const sourceNameId = useId();
  // Measured comparisons already list a dated reason beside the ratio.
  const late =
    source.completeness.state === "not-measured-yet"
      ? lateStoredCount(source)
      : null;

  return (
    <>
      <TableBody>
        <TableRow className="max-sm:grid max-sm:grid-cols-2">
          <TableHead
            className={
              "text-foreground col-span-2 h-auto font-normal whitespace-normal max-sm:mt-2"
            }
            scope="row"
          >
            <Button
              aria-expanded={expanded}
              aria-controls={courtsId}
              aria-label={t("common.court")}
              aria-labelledby={`${toggleId} ${sourceNameId}`}
              id={toggleId}
              className="me-1"
              onClick={() => setExpanded((value) => !value)}
              size="icon"
              variant="ghost"
            >
              <DirectionalIcon
                icon={ChevronRightIcon}
                flip={!expanded}
                className={cn(expanded && "rotate-90")}
              />
            </Button>
            <a
              className="decoration-border underline underline-offset-2 hover:decoration-current"
              href={sanitizeHref(source.publicHomeUrl)}
              id={sourceNameId}
              rel="noreferrer"
            >
              <bdi>{source.name}</bdi>
              {qualifier !== null && (
                <span className="text-muted-foreground">
                  {" · "}
                  <bdi>{qualifier}</bdi>
                </span>
              )}
            </a>
            {source.health.state !== "current" && (
              <div className="mt-1 ps-1 text-xs">
                <SourceHealth source={source} />
              </div>
            )}
          </TableHead>
          <TableCell numeric>
            <span className="text-muted-foreground block text-xs sm:hidden">
              {t("common.decisions")}
            </span>
            {format.number(source.publishedDecisions)}
          </TableCell>

          <TableCell numeric>
            <span className="text-muted-foreground block text-xs whitespace-normal sm:hidden">
              {t("caseLaw.corpusStatus.newLast7Days")}
            </span>
            <Delta value={source.addedLastWeek} />
          </TableCell>
          <TableCell className="col-span-2 whitespace-normal max-sm:mb-2">
            <div className="text-muted-foreground mb-1 text-xs sm:hidden">
              <DottedDetail
                detail={t("caseLaw.coverage.completenessHelp")}
                title={t("caseLaw.coverage.completeness")}
              >
                {t("caseLaw.coverage.completeness")}
              </DottedDetail>
            </div>
            <SourceCompleteness
              completeness={source.completeness}
              knownGaps={source.knownGaps}
            />
            {late !== null && (
              <div className="text-muted-foreground text-xs">
                {t("common.outOfDate")}
                {late.asOf !== null && (
                  <div>
                    <CompletenessReasonLabel
                      reason={{ type: "held-count-stale", asOf: late.asOf }}
                    />
                  </div>
                )}
              </div>
            )}
            {source.publisherCensus.type === "unknown" ? (
              <Collapsible className="mt-1">
                <CollapsibleTrigger className="flex">
                  <span className="text-muted-foreground inline-flex items-center gap-1 text-xs">
                    <DirectionalIcon
                      icon={ChevronRightIcon}
                      className="size-3"
                    />
                    {t("common.details")}
                  </span>
                </CollapsibleTrigger>
                <CollapsiblePanel keepMounted>
                  <SourcePublisherCensus census={source.publisherCensus} />
                </CollapsiblePanel>
              </Collapsible>
            ) : (
              <SourcePublisherCensus census={source.publisherCensus} />
            )}
          </TableCell>
        </TableRow>
      </TableBody>
      <TableBody hidden={!expanded} id={courtsId}>
        {source.courts.map((row) => (
          <TableRow
            className="max-sm:flex max-sm:items-center max-sm:justify-between"
            key={row.court ?? "other-courts"}
          >
            <TableHead className="font-normal whitespace-normal" scope="row">
              <span className="ps-8">
                {row.court ?? t("caseLaw.corpusStatus.otherCourts")}
              </span>
            </TableHead>
            <TableCell numeric>{format.number(row.decisions)}</TableCell>
            <TableCell
              className="max-sm:hidden"
              colSpan={SOURCE_COLUMN_COUNT - 2}
            />
          </TableRow>
        ))}
      </TableBody>
    </>
  );
};

const SourcePublisherCensus = ({
  census: { type, measurement },
}: {
  census: CaseLawCoverageSource["publisherCensus"];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const labels = {
    unknown: "caseLaw.coverage.notMeasuredYet",
    "none-recorded": "caseLaw.coverage.censusComplete",
    known: "caseLaw.coverage.censusIncomplete",
  } as const;
  const tones = {
    unknown: "neutral",
    "none-recorded": "success",
    known: "warning",
  } as const;
  return (
    <div className="mb-1 flex flex-col gap-0.5 wrap-anywhere">
      <ReviewStatusBadge
        tone={tones[type]}
        className="max-w-full whitespace-normal"
      >
        {t(labels[type])}
      </ReviewStatusBadge>
      {measurement.publisher !== null && (
        <span className="text-muted-foreground text-xs tabular-nums">
          {t("caseLaw.coverage.censusComparison", {
            stored: format.number(measurement.stored),
            publisher: format.number(measurement.publisher),
            withText: format.number(measurement.withText),
          })}
          <span className="block">
            {t("caseLaw.coverage.censusSliceMemberships")}
          </span>
        </span>
      )}
      {measurement.observedAt !== null && (
        <ObservedOn asOf={measurement.observedAt} />
      )}
    </div>
  );
};

const SourceCompleteness = ({
  completeness,
  knownGaps,
}: {
  completeness: CaseLawSourceCompleteness;
  /** The source's own decision-by-decision reconciliation, when it has one. */
  knownGaps: CaseLawCoverageSource["knownGaps"];
}) => {
  const t = useTranslations();

  switch (completeness.state) {
    case "not-measured-yet":
    case "not-counted-yet": {
      const label = t(
        completeness.state === "not-measured-yet"
          ? "caseLaw.coverage.notMeasuredYet"
          : "caseLaw.coverage.notCountedYet",
      );
      // Nothing to compare yet, but a publisher read that keeps failing
      // still says since when.
      return completeness.reasons.length === 0 ? (
        <span className="text-muted-foreground text-xs wrap-break-word">
          {label}
        </span>
      ) : (
        <div className="text-muted-foreground flex flex-col gap-0.5 text-xs wrap-break-word">
          <span>{label}</span>
          <ul>
            {completeness.reasons.map((reason) => (
              <li key={reason.type}>
                <CompletenessReasonLabel reason={reason} />
              </li>
            ))}
          </ul>
        </div>
      );
    }
    case "complete":
    case "incomplete":
    case "unverified":
      return (
        <MeasuredCompleteness
          completeness={completeness}
          knownGaps={knownGaps}
        />
      );
    default: {
      completeness satisfies never;
      return panic("Unhandled case-law source completeness state");
    }
  }
};

/**
 * A measured source's ratio and the evidence that supports its verdict.
 */
const MeasuredCompleteness = ({
  completeness,
  knownGaps,
}: {
  completeness: CaseLawMeasuredCompleteness;
  knownGaps: CaseLawCoverageSource["knownGaps"];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const counts = {
    reported: completeness.reported,
    stored: completeness.stored,
    verdict: completeness.state,
    knownMissing:
      knownGaps.type === "reconciled" ? knownGaps.summary.missing : null,
  };
  const percent = caseLawCompletenessPercent(counts);

  return (
    <div className="flex min-w-0 flex-col gap-1 wrap-break-word">
      {percent === null ? (
        <span className="text-muted-foreground">{NO_VALUE}</span>
      ) : (
        <span
          role="meter"
          aria-label={t("caseLaw.coverage.completeness")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={format.number(percent / 100, PERCENT_FORMAT)}
          className="bg-muted block h-1.5 w-full overflow-hidden rounded-full"
        >
          <span
            className="bg-foreground-muted block h-full rounded-full"
            style={{ width: `${percent}%` }}
          />
        </span>
      )}
      <CompletenessVerdict completeness={completeness} />
    </div>
  );
};

type CaseLawCompletenessReason = Extract<
  CaseLawSourceCompleteness,
  { state: "unverified" }
>["reasons"][number];

const COMPLETENESS_REASON_KEYS = {
  "self-measured": "caseLaw.coverage.reasonSelfMeasured",
  "snapshot-denominator": "caseLaw.coverage.reasonSnapshotTotal",
  "operator-stated": "caseLaw.coverage.reasonOperatorStated",
  "window-suspect": "caseLaw.coverage.reasonRoundFigure",
  "held-exceeds-published": "caseLaw.coverage.reasonHeldExceedsPublished",
  "units-differ": "caseLaw.coverage.reasonUnitsDiffer",
  "published-count-read-not-recorded":
    "caseLaw.coverage.reasonPublishedCountReadNotRecorded",
  "not-reconciled": "caseLaw.coverage.reasonNotReconciled",
  "updates-not-current": "caseLaw.coverage.reasonUpdatesNotCurrent",
} as const satisfies Record<
  Exclude<
    CaseLawCompletenessReason,
    { asOf: string } | { since: string }
  >["type"],
  TranslationKey
>;

/** Why a measured source is not stated complete, one line per reason. */
const CompletenessReasonLabel = ({
  reason,
}: {
  reason: CaseLawCompletenessReason;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  switch (reason.type) {
    case "self-measured":
    case "snapshot-denominator":
    case "operator-stated":
    case "window-suspect":
    case "held-exceeds-published":
    case "units-differ":
    case "published-count-read-not-recorded":
    case "not-reconciled":
    case "updates-not-current":
      return t(COMPLETENESS_REASON_KEYS[reason.type]);
    case "held-count-stale":
      return t("caseLaw.coverage.reasonHeldCountStale", {
        date: observedDate(reason.asOf, format),
      });
    case "published-count-stale":
      return t("caseLaw.coverage.reasonPublishedCountStale", {
        date: observedDate(reason.asOf, format),
      });
    case "published-count-unreadable":
      return t("caseLaw.coverage.reasonPublishedCountUnreadable", {
        date: observedDate(reason.since, format),
      });
    default:
      reason satisfies never;
      return panic("Unhandled case-law completeness reason");
  }
};

/**
 * The verdict beside the ratio: complete, how many are missing, or not
 * verified with every reason. A ratio alone never states completeness.
 */
const CompletenessVerdict = ({
  completeness,
}: {
  completeness: CaseLawMeasuredCompleteness;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  switch (completeness.state) {
    case "complete":
      return (
        <span className="text-xs">
          {t("caseLaw.coverage.countsMatch", {
            storedDate: observedDate(completeness.storedAsOf, format),
            reportedDate: observedDate(completeness.reportedAsOf, format),
          })}
        </span>
      );
    case "incomplete":
      return (
        <span className="text-xs">
          {t("caseLaw.coverage.decisionsMissing", {
            count: completeness.missing,
          })}
        </span>
      );
    case "unverified":
      return (
        <div className="flex flex-col gap-0.5 text-xs">
          <span>{t("caseLaw.coverage.notVerified")}</span>
          <ul className="text-muted-foreground wrap-break-word">
            {completeness.reasons.map((reason) => (
              <li key={reason.type}>
                <CompletenessReasonLabel reason={reason} />
              </li>
            ))}
          </ul>
        </div>
      );
    default:
      completeness satisfies never;
      return panic("Unhandled case-law measured completeness state");
  }
};

/** When the publisher's total was read, which is not when the corpus was counted. */
const ObservedOn = ({ asOf }: { asOf: string }) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <span className="text-muted-foreground text-xs wrap-break-word">
      {t("caseLaw.coverage.totalFrom", { date: observedDate(asOf, format) })}
    </span>
  );
};

/** An observation instant as a calendar day; the hour it was read is nobody's fact. */
const observedDate = (
  value: string,
  format: ReturnType<typeof useFormatter>,
): string => {
  const date = parseDeterministicDate(value);
  return date === null ? value : format.dateTime(date, CALENDAR_DATE_FORMAT);
};

/** An instant with its time of day: when this page's figures were taken. */
const observedInstant = (
  value: string,
  format: ReturnType<typeof useFormatter>,
): string => {
  const date = parseDeterministicDate(value);
  return date === null
    ? value
    : format.dateTime(date, MEDIUM_DATE_SHORT_TIME_FORMAT);
};
