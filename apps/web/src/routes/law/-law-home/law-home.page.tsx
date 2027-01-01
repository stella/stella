import { useDeferredValue, useState } from "react";

import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import {
  parseStatuteQuery,
  type StatuteQueryIntent,
} from "@stll/api-contract/statute-query-intent";
import { createStatuteRouteParams } from "@stll/api-contract/statute-route";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { LandingEmpty, LandingRowsPending } from "@stll/ui/landing";

import { publicLawAskScope } from "@/components/public-law-search";
import {
  publicCaseLawCountryFromParam,
  toCaseLawCountryParam,
} from "@/features/case-law/case-law-jurisdiction";
import { useDecisionColumnPreferences } from "@/features/case-law/decision-column-preferences";
import { openDecisionMatch } from "@/features/case-law/open-decision-match";
import { latestDecisionsOptions } from "@/features/case-law/queries/decisions";
import { useCaseLawReadingLanguages } from "@/features/case-law/reading-languages";
import { useLawHistory } from "@/features/law-search-history/law-search-history-query";
import { openStatuteMatch } from "@/features/statutes/open-statute-match";
import { legislationShelfOptions } from "@/features/statutes/queries/statutes";
import { useFormatter } from "@/i18n/formatting-context";
import { caseLawCountryName } from "@/lib/case-law-route";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { formatValidityDate } from "@/lib/statutes/statute-format";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  DecisionSummary,
  LAW_ROW_CLASS,
  LawSummary,
} from "@/routes/law/-components/law-summary-row";
import {
  lawHomeDescriptor,
  type LawScope,
  statuteCountryOf,
} from "@/routes/law/-law-home/jurisdictions.logic";
import { LawDatabaseStatus } from "@/routes/law/-law-home/law-database-status";
import { LawEntryBox } from "@/routes/law/-law-home/law-entry-box";
import {
  LawHomeHeadingLinkLabel,
  LawHomeShell,
  LawHomeSignalsLabel,
  LawHomeTopCourtsLabel,
} from "@/routes/law/-law-home/law-home.pending";
import { LawRecent } from "@/routes/law/-law-home/law-recent";
import {
  type LawHomeScope,
  LawScopePicker,
} from "@/routes/law/-law-home/law-scope-picker";

/** Decisions per court in the top-courts column: a sample, not a list. */
const DECISIONS_PER_COURT = 2;

/** Acts per side of the legislation shelf in the signals column. */
const ACTS_PER_SHELF_SIDE = 3;

/** Whether the entry belongs to the legislation corpus rather than case law. */
const wantsStatutes = (
  scope: LawHomeScope,
  intent: StatuteQueryIntent,
): boolean => {
  switch (scope) {
    case "all":
      return intent.type === "act";
    case "decisions":
      return false;
    case "statutes":
      return true;
    default: {
      scope satisfies never;
      return panic(`Unhandled scope: ${String(scope)}`);
    }
  }
};

const routeApi = getRouteApi("/law/");

type LawHomeBrowseProps = {
  countryParam: ReturnType<typeof toCaseLawCountryParam>;
  statuteCountry: ReturnType<typeof statuteCountryOf>;
};

/** The ways into the database are tapped first on a phone: full touch height. */
const BROWSE_LINK_CLASS_NAME = "pointer-coarse:min-h-11";

const LawHomeBrowse = ({
  countryParam,
  statuteCountry,
}: LawHomeBrowseProps) => {
  const t = useTranslations();

  return (
    <nav className="flex flex-wrap items-center gap-2">
      <Button
        className={BROWSE_LINK_CLASS_NAME}
        render={<Link params={{ country: countryParam }} to="/law/$country" />}
        size="sm"
        variant="outline"
      >
        {t("caseLaw.browse.courts")}
      </Button>
      {statuteCountry !== null && (
        <Button
          className={BROWSE_LINK_CLASS_NAME}
          render={
            <Link
              params={{ country: statuteCountry }}
              to="/law/$country/statutes"
            />
          }
          size="sm"
          variant="outline"
        >
          {t("statutes.title")}
        </Button>
      )}
      <Button
        className={BROWSE_LINK_CLASS_NAME}
        render={<Link to="/law/coverage" />}
        size="sm"
        variant="outline"
      >
        {t("caseLaw.coverage.title")}
      </Button>
    </nav>
  );
};

export function LawHomePage() {
  const t = useTranslations();
  const format = useFormatter();
  const readingLanguages = useCaseLawReadingLanguages();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const routeNavigate = routeApi.useNavigate();
  const country = routeApi.useSearch({ select: (search) => search.country });
  const decisionNotFound = routeApi.useSearch({
    select: (search) => search.notFound,
  });

  useExternalSyncEffect(() => {
    if (!decisionNotFound) {
      return;
    }
    notifyUserProblem("expected", t("caseLaw.decisionNotFound"));
    detached(
      routeNavigate({
        replace: true,
        search: (previous) => ({ ...previous, notFound: undefined }),
      }),
      "law-home.clear-not-found",
    );
  }, [decisionNotFound, routeNavigate, t]);

  const scope =
    publicCaseLawCountryFromParam(country) ??
    panic("The law route rendered without a launch-ready country.");
  // The same list Recent shows, so recording and listing share one query.
  const {
    importStatus: historyImport,
    list: history,
    record: historyRecord,
    scope: historyOwner,
  } = useLawHistory({ filter: "all", country: scope });
  const hasHistory = history.status === "ready" && history.entries.length > 0;
  // A reader who removes entries keeps the column for the visit: the last one
  // must not take away the list they are working in.
  const historyId =
    historyOwner === null
      ? null
      : `${historyOwner.userId}:${historyOwner.organizationId}:${scope}`;
  const [editedHistoryId, setEditedHistoryId] = useState<string | null>(null);
  // Nothing searched or opened here yet: the column has nothing to say, so
  // the others take its room. A failed read or import still says so. The
  // loader reads the history before the page is drawn; where it is still on
  // its way (a reload of the server's paint), the column joins once it has
  // something to show, instead of coming and going for a reader without one.
  const isHistoryUnused =
    historyId === null ||
    (history.status !== "error" &&
      !hasHistory &&
      editedHistoryId !== historyId &&
      historyImport.type !== "error");
  const countryParam = toCaseLawCountryParam(scope);
  // The results page reads this jurisdiction's stored excerpt length too, so
  // the lookup below and the list it falls back to share one cached result set.
  const { layout } = useDecisionColumnPreferences(countryParam);
  const statuteCountry = statuteCountryOf(scope);
  const descriptor = lawHomeDescriptor(scope);

  const [queryInput, setQueryInput] = useState("");
  const [requestedScope, setRequestedScope] = useState<LawHomeScope>("all");

  const corpora: readonly LawScope[] =
    descriptor === null ? ["decisions"] : descriptor.scopes;
  // A jurisdiction switch can retire the chosen scope; fall back rather than
  // resetting the choice in an effect.
  const activeScope: LawHomeScope =
    requestedScope !== "all" && !corpora.includes(requestedScope)
      ? "all"
      : requestedScope;

  // Deferred: the reader's practice languages arrive after the first paint,
  // and the shelf already drawn stays while it is read again in them, rather
  // than suspending back to its skeleton.
  const shelfLanguages = useDeferredValue(readingLanguages);
  const { data: latest } = useSuspenseQuery(
    latestDecisionsOptions(scope, shelfLanguages),
  );
  const shelfQuery = useQuery({
    ...legislationShelfOptions(scope),
    enabled: statuteCountry !== null,
  });
  const shelfView = queryView(shelfQuery);
  useQueryViewError(shelfView, "LawHome:query");
  const shelf = shelfView.type === "items" ? shelfView.items : undefined;

  /**
   * The one dispatch every entry takes, whether typed and submitted or
   * pressed as a row: the named act, else the named decision, else the
   * results screen of whichever corpus the scope points at.
   */
  const runEntry = async (entry: string) => {
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
      return;
    }
    historyRecord.mutate({ kind: "search", query: trimmed, country: scope });

    if (
      statuteCountry !== null &&
      wantsStatutes(activeScope, parseStatuteQuery(statuteCountry, trimmed))
    ) {
      const opened = await openStatuteMatch({
        country: statuteCountry,
        navigate,
        q: trimmed,
        queryClient,
      });
      if (!opened) {
        await navigate({
          params: { country: statuteCountry },
          search: { q: trimmed },
          to: "/law/$country/statutes",
        });
      }
      return;
    }

    const opened = await openDecisionMatch({
      excerpt: layout.excerpt,
      navigate,
      queryClient,
      search: { country: countryParam, q: trimmed },
      readingLanguages,
    });
    if (opened) {
      return;
    }
    await navigate({
      search: { country: countryParam, q: trimmed },
      to: "/law/cases",
    });
  };

  const rerunSearch = (entry: string) => {
    setQueryInput(entry);
    detached(runEntry(entry), "law-home.recent-search");
  };

  const topCourtRows = latest.courts.flatMap((group) =>
    group.decisions.slice(0, DECISIONS_PER_COURT).map((decision) => ({
      decision,
      court: group.court,
    })),
  );
  // What moved in the law lately: acts that just came into force, then acts
  // about to. Court signals join here once the corpus reports them.
  const signalRows =
    shelf === undefined
      ? []
      : [
          ...shelf.recentlyInForce
            .slice(0, ACTS_PER_SHELF_SIDE)
            .map((item) => ({ item, side: "recentlyInForce" as const })),
          ...shelf.enteringIntoForce
            .slice(0, ACTS_PER_SHELF_SIDE)
            .map((item) => ({ item, side: "enteringIntoForce" as const })),
        ];
  const hasShelfFailed =
    shelfView.type === "error" ||
    shelf?.unavailableReason !== undefined ||
    (shelfView.type === "items" && shelfView.refetchError !== undefined);
  const hasNoSignals =
    shelfView.type === "empty" ||
    (shelfView.type === "items" && signalRows.length === 0 && !hasShelfFailed);
  const signalLine = (
    side: "enteringIntoForce" | "recentlyInForce",
    validFrom: string | null,
  ): string | null => {
    const date = formatValidityDate(validFrom, format);
    if (date === null) {
      return null;
    }
    return side === "recentlyInForce"
      ? t("statutes.inForceSince", { date })
      : t("lawHome.inForceFrom", { date });
  };
  const signalRowsOf = (actsCountry: string) => {
    if (signalRows.length === 0) {
      return hasShelfFailed ? (
        <LandingEmpty>{t("common.loadFailed")}</LandingEmpty>
      ) : (
        <LandingRowsPending label={t("common.loading")} />
      );
    }
    return signalRows.map(({ item, side }) => {
      const label = statuteDisplayLabel(item);
      const params = createStatuteRouteParams({
        country: actsCountry,
        documentId: item.id,
        eli: item.eli,
        slug: item.slug,
        version: side === "enteringIntoForce" ? item.versionValidFrom : null,
      });
      const destination =
        params.version === undefined
          ? { to: "/law/$country/statutes/$slug" as const, params }
          : {
              to: "/law/$country/statutes/$slug/v/$version" as const,
              params: { ...params, version: params.version },
            };
      return (
        <Link className={LAW_ROW_CLASS} key={item.id} {...destination}>
          <LawSummary
            title={label.subject || label.text}
            meta={
              <bdi>
                {[
                  label.subject ? label.identity : null,
                  signalLine(side, item.versionValidFrom),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </bdi>
            }
          />
        </Link>
      );
    });
  };

  return (
    <LawHomeShell
      browse={
        <LawHomeBrowse
          countryParam={countryParam}
          statuteCountry={statuteCountry}
        />
      }
      entry={
        <LawEntryBox
          askScope={publicLawAskScope(
            "case_law",
            scope,
            t("chat.mention.corpus.caseLaw", {
              country: caseLawCountryName(format, scope),
            }),
          )}
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          onQueryChange={setQueryInput}
          onSubmit={() => detached(runEntry(queryInput), "law-home.submit")}
          pickers={
            <LawScopePicker
              corpora={corpora}
              onScopeChange={setRequestedScope}
              scope={activeScope}
            />
          }
          placeholder={t("lawHome.searchPlaceholder")}
          query={queryInput}
          searchLabel={t("lawHome.searchLabel")}
          status={<LawDatabaseStatus country={scope} />}
        />
      }
      recent={
        isHistoryUnused ? null : (
          <LawRecent
            country={scope}
            onEdit={() => setEditedHistoryId(historyId)}
            onSearch={rerunSearch}
          />
        )
      }
      topCourts={{
        heading: (
          <Link
            className="underline-offset-4 hover:underline"
            search={{ country: countryParam }}
            to="/law/cases"
          >
            <LawHomeHeadingLinkLabel>
              <LawHomeTopCourtsLabel />
            </LawHomeHeadingLinkLabel>
          </Link>
        ),
        rows: topCourtRows.map(({ decision }) => (
          <DecisionSummary key={decision.id} decision={decision} />
        )),
      }}
      signals={
        statuteCountry === null || hasNoSignals
          ? null
          : {
              heading: (
                <Link
                  className="underline-offset-4 hover:underline"
                  params={{ country: statuteCountry }}
                  to="/law/$country/statutes"
                >
                  <LawHomeHeadingLinkLabel>
                    {signalRows.length === 0 ? (
                      <LawHomeSignalsLabel />
                    ) : (
                      t("lawHome.newAndChangedLaws")
                    )}
                  </LawHomeHeadingLinkLabel>
                </Link>
              ),
              rows: signalRowsOf(statuteCountry),
            }
      }
    />
  );
}
