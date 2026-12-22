import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { buttonVariants } from "@stll/ui/button";
import { COMPOSER_PICKER_TRIGGER_CLASS } from "@stll/ui/composer";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowRightIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { ReviewStatusDot } from "@stll/ui/review-severity-dot";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { caseLawCoverageAnchor } from "@/features/case-law/case-law-jurisdiction";
import { caseLawSourceQualifiers } from "@/features/case-law/case-law-source-label.logic";
import {
  CASE_LAW_HEALTH_LABEL_KEYS,
  CASE_LAW_HEALTH_TONES,
  CaseLawHealthSignal,
  CaseLawSourceHealthLabel,
  caseLawStateDay,
} from "@/features/case-law/components/case-law-health-signal";
import { caseLawCorpusStatusOptions } from "@/features/case-law/queries/decisions";
import { useElapsedTime, useFormatter } from "@/i18n/formatting-context";
import { caseLawCountryName } from "@/lib/case-law-route";
import { parseDeterministicDate } from "@/lib/deterministic-date";
import { queryView } from "@/lib/query-view.logic";
import { FULL_DATE_MEDIUM_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  caseLawFreshnessHeadline,
  caseLawSourcesBehind,
  SOURCES_BEHIND_SHOWN,
} from "@/routes/law/-law-home/law-database-status.logic";

/**
 * The corpus's freshness, where the chat's status row keeps its meter: a
 * sentence about the data ("Case law updated 4 days ago") with the country's
 * state as its dot. The subject is part of the sentence because the badge
 * sits under a search box: a bare "Stalled" there reads as the search being
 * stuck. The API derives the state and the instant together, so the time and
 * the dot never disagree, and the coverage page states the same country.
 *
 * Pressing it opens what a reader checks before trusting a search (how much
 * is searchable, when it was updated, which sources are behind and since
 * when) and the way into the coverage page, which lands on this country's
 * section.
 * Nothing is shown until the status is known; a dot that cannot say when
 * would be a decoration. Its box is held meanwhile: the badge is often the
 * row's only content, so an empty slot would collapse the row and push the
 * page down when a newly picked country's status arrives.
 */
export const LawDatabaseStatus = ({ country }: { country: string }) => {
  const t = useTranslations();
  const format = useFormatter();
  const elapsed = useElapsedTime();
  const statusQuery = useQuery(caseLawCorpusStatusOptions(country));
  const statusView = queryView(statusQuery);
  useQueryViewError(statusView, "LawDatabaseStatus:query");
  const status = statusView.type === "items" ? statusView.items : undefined;

  const updatedAt = status?.updatedAt ?? null;
  if (status === undefined || updatedAt === null) {
    return (
      <span
        aria-hidden="true"
        className={cn(COMPOSER_PICKER_TRIGGER_CLASS, "invisible")}
      >
        {t("caseLaw.coverage.healthCurrent")}
      </span>
    );
  }
  const headline = caseLawFreshnessHeadline(status);
  const freshness = (() => {
    if (headline.type === "unsynced") {
      return t(headline.key);
    }
    // The newest sync is when the country's case law last changed; the
    // sources still behind it are counted beside it, never averaged into it.
    const time = elapsed(headline.latestSourceSyncAt);
    return headline.sourcesBehind === 0
      ? t("caseLaw.freshness.updated", { time })
      : t("caseLaw.freshness.updatedSourcesBehind", {
          time,
          count: headline.sourcesBehind,
        });
  })();
  const latestSyncDate =
    headline.type === "synced"
      ? parseDeterministicDate(headline.latestSourceSyncAt)
      : null;
  const countryName = caseLawCountryName(format, country);
  const sources = caseLawSourcesBehind(status.sources);
  const qualifiers = caseLawSourceQualifiers(status.sources);
  const unlisted = sources.behind.length - SOURCES_BEHIND_SHOWN;

  return (
    <Popover>
      <PopoverTrigger
        appearance="caption"
        aria-label={t("caseLaw.freshness.accessibleName", {
          freshness,
          health: t(CASE_LAW_HEALTH_LABEL_KEYS[status.health]),
        })}
        className="max-w-full"
      >
        <ReviewStatusDot tone={CASE_LAW_HEALTH_TONES[status.health]} />
        <TruncatedText hint={false}>{freshness}</TruncatedText>
      </PopoverTrigger>
      <PopoverPanel
        align="end"
        className="max-w-[min(28rem,90vw)]"
        side="bottom"
      >
        <div className="flex items-center justify-between gap-4">
          <PopoverTitle className="font-medium" size="sm">
            {countryName}
          </PopoverTitle>
          <CaseLawHealthSignal className="text-xs" health={status.health} />
        </div>
        {status.ingestionRun?.state === "not-running" && (
          <p className="text-muted-foreground text-xs">
            {status.ingestionRun.lastEventAt === null
              ? t("caseLaw.coverage.ingestionNotRunning")
              : t("caseLaw.coverage.ingestionNotRunningSince", {
                  date: caseLawStateDay(
                    format,
                    status.ingestionRun.lastEventAt,
                  ),
                })}
          </p>
        )}
        <DetailsGrid>
          <DetailsItem label={t("caseLaw.coverage.searchable")}>
            <span className="tabular-nums">
              {format.number(status.decisions)}
            </span>
          </DetailsItem>
          {headline.type === "synced" && (
            <DetailsItem label={t("common.lastUpdated")}>
              {elapsed(headline.latestSourceSyncAt)}
              {latestSyncDate !== null && (
                <span className="text-muted-foreground block">
                  {format.dateTime(
                    latestSyncDate,
                    FULL_DATE_MEDIUM_TIME_FORMAT,
                  )}
                </span>
              )}
            </DetailsItem>
          )}
          {sources.tracked > 0 && (
            <DetailsItem label={t("caseLaw.freshness.regularSourcesCurrent")}>
              <span className="tabular-nums">
                {t("common.stepProgress", {
                  current: format.number(sources.current),
                  total: format.number(sources.tracked),
                })}
              </span>
            </DetailsItem>
          )}
        </DetailsGrid>
        {sources.behind.length > 0 && (
          // Only the sources behind, oldest first: the reader's question is
          // which part of the corpus lags and since when, not a roll call.
          <ul
            aria-label={t("caseLaw.freshness.sourcesBehind")}
            className="flex flex-col gap-1 text-xs"
          >
            {sources.behind
              .slice(0, SOURCES_BEHIND_SHOWN)
              .map(({ adapterKey, health, lastSyncAt, name }) => {
                const qualifier = qualifiers.get(adapterKey) ?? null;
                return (
                  <li
                    className="flex min-w-0 items-center justify-between gap-3"
                    key={adapterKey}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <ReviewStatusDot
                        tone={CASE_LAW_HEALTH_TONES[health.state]}
                      />
                      <TruncatedText>
                        <bdi>{name}</bdi>
                        {qualifier !== null && (
                          <span className="text-muted-foreground">
                            {" · "}
                            <bdi>{qualifier}</bdi>
                          </span>
                        )}
                      </TruncatedText>
                    </span>
                    <span className="text-muted-foreground shrink-0 tabular-nums">
                      {/* A failing or unscheduled source says so
                          and since when; the others say how long ago they
                          synced. */}
                      {lastSyncAt === null ||
                      health.state === "failing" ||
                      health.state === "not-run" ? (
                        <CaseLawSourceHealthLabel health={health} />
                      ) : (
                        elapsed(lastSyncAt)
                      )}
                    </span>
                  </li>
                );
              })}
            {unlisted > 0 && (
              <li className="text-muted-foreground">
                {t("caseLaw.freshness.moreSourcesBehind", { count: unlisted })}
              </li>
            )}
          </ul>
        )}
        {/* This panel answers whether to trust a search here; the coverage
            page answers why, source by source and court by court, and opens
            on this country. Styled as the page's other secondary action,
            the Recent list's "Show more". */}
        <Link
          className={cn(
            buttonVariants({ size: "xs", variant: "ghost" }),
            "self-start",
          )}
          hash={caseLawCoverageAnchor(country)}
          to="/law/coverage"
        >
          {t("caseLaw.coverage.title")}
          <DirectionalIcon icon={ArrowRightIcon} />
        </Link>
      </PopoverPanel>
    </Popover>
  );
};
