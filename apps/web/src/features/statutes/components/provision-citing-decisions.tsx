import { useId, useRef, useState } from "react";
import type { RefObject } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { PROVISION_CITING_FILTER_LIMITS } from "@stll/api-contract/provision-citing-decisions";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import type { Block } from "@stll/legal-ast/document-ast";
import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Skeleton } from "@stll/ui/skeleton";

import { CollectionEmpty } from "@/components/collection-empty";
import {
  searchQueryParam,
  toSearchQuery,
} from "@/components/collection-empty.logic";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { CitingDecisionItem } from "@/features/statutes/components/citing-decision-item";
import { orderCitingDecisions } from "@/features/statutes/components/provision-citing-decisions.logic";
import {
  citingDecisionsInfiniteOptions,
  statuteCitationCountsOptions,
  topCitingDecisionsOptions,
} from "@/features/statutes/queries/citing-decisions";
import { readProvisionCitingSearch } from "@/features/statutes/statute-page-search";
import type { ProvisionCitingSearch } from "@/features/statutes/statute-page-search";
import { provisionCitationForBlock } from "@/features/statutes/statute-reader-blocks";
import { useFormatter } from "@/i18n/formatting-context";
import type { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import type { PublicLawData } from "@/lib/public-law-api";
import { queryView } from "@/lib/query-view.logic";

import { ProvisionSection } from "./provision-section";

export type CitingDecisionRow = PublicLawData<
  (typeof api.case.provisions)["citing-decisions"]["post"]
>["items"][number];

type ProvisionCitingDecisionsProps = {
  citations: ReturnType<typeof useProvisionCitations>;
  currentVersionValidFrom: string | null;
  filters: ProvisionCitingSearch;
  onFiltersChange: (filters: ProvisionCitingSearch) => void;
};

type CitingDecisionsFiltersProps = {
  courtFieldRef: RefObject<HTMLInputElement | null>;
  filters: ProvisionCitingSearch;
  onFiltersChange: (filters: ProvisionCitingSearch) => void;
};

/**
 * The court and year fields and the sort. They hold what is typed in their own
 * state, so a keystroke renders the fields alone, never the list under them.
 */
const CitingDecisionsFilters = ({
  courtFieldRef,
  filters,
  onFiltersChange,
}: CitingDecisionsFiltersProps) => {
  const t = useTranslations();
  // The year field keeps what was typed (no clamping on blur); a year outside
  // the range blocks the filter and says why, as the native field did.
  const [yearOutOfRange, setYearOutOfRange] = useState(false);
  const yearErrorId = useId();
  // The fields hold what is typed and stay mounted, so focus stays in them
  // through a submit. A filter change from outside (Back, a link, Clear
  // search) puts the filters the list is read with back into them.
  const filtersShown = JSON.stringify([
    filters.citingCourt,
    filters.citingYear,
  ]);
  const [filtersSeen, setFiltersSeen] = useState(filtersShown);
  const [courtDraft, setCourtDraft] = useState(filters.citingCourt ?? "");
  const [yearDraft, setYearDraft] = useState<number | null>(
    filters.citingYear ?? null,
  );
  // The year field keeps its typed text when its value turns empty, so a reset
  // that changes the year remounts it; a submit leaves it as typed.
  const [yearFieldGeneration, setYearFieldGeneration] = useState(0);
  if (filtersSeen !== filtersShown) {
    setFiltersSeen(filtersShown);
    setCourtDraft(filters.citingCourt ?? "");
    if (yearDraft !== (filters.citingYear ?? null)) {
      setYearFieldGeneration(yearFieldGeneration + 1);
    }
    setYearDraft(filters.citingYear ?? null);
    setYearOutOfRange(false);
  }
  return (
    <>
      <Form
        density="compact"
        layout="inline"
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const courtField = fields.get("court");
          const year = fields.get("year");
          const yearValue =
            typeof year === "string" && year !== "" ? Number(year) : undefined;
          const outOfRange =
            yearValue !== undefined &&
            (!Number.isInteger(yearValue) ||
              yearValue < PROVISION_CITING_FILTER_LIMITS.yearMin ||
              yearValue > PROVISION_CITING_FILTER_LIMITS.yearMax);
          setYearOutOfRange(outOfRange);
          if (outOfRange) {
            return;
          }
          // The court the list is read with is the one the empty state
          // names: both trimmed by the search owner.
          const court = toSearchQuery(
            typeof courtField === "string" ? courtField : "",
          );
          onFiltersChange(
            readProvisionCitingSearch({
              citingCourt: searchQueryParam(court),
              citingYear: yearValue,
              citingSort: filters.citingSort,
            }),
          );
        }}
      >
        <Input
          aria-label={t("common.court")}
          className="min-w-24 flex-1"
          size="sm"
          onChange={(event) => setCourtDraft(event.target.value)}
          ref={courtFieldRef}
          value={courtDraft}
          maxLength={PROVISION_CITING_FILTER_LIMITS.courtChars}
          name="court"
          placeholder={t("statutes.citingDecisionsCourtPlaceholder")}
          type="search"
        />
        <NumberInput
          allowOutOfRange
          key={yearFieldGeneration}
          className="w-24"
          onValueChange={setYearDraft}
          value={yearDraft}
          // A year, not a quantity: no thousands separator.
          format={{ useGrouping: false }}
          inputProps={{
            "aria-describedby": yearOutOfRange ? yearErrorId : undefined,
            "aria-invalid": yearOutOfRange || undefined,
            "aria-label": t("statutes.citingDecisionsYear"),
            placeholder: t("statutes.citingDecisionsYearPlaceholder"),
          }}
          max={PROVISION_CITING_FILTER_LIMITS.yearMax}
          min={PROVISION_CITING_FILTER_LIMITS.yearMin}
          name="year"
          size="sm"
          step={1}
        />
        <Button size="sm" type="submit" variant="ghost">
          {t("common.filter")}
        </Button>
        <Select
          onValueChange={(value) => {
            if (value !== null) {
              onFiltersChange({ ...filters, citingSort: value });
            }
          }}
          value={filters.citingSort}
        >
          <SelectTrigger aria-label={t("common.sort")} size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">
              {t("statutes.citingDecisionsSortDate")}
            </SelectItem>
            <SelectItem value="citations">
              {t("statutes.citingDecisionsSortCitations")}
            </SelectItem>
          </SelectContent>
        </Select>
      </Form>
      {yearOutOfRange && (
        <p
          className="text-destructive-foreground text-xs"
          id={yearErrorId}
          role="alert"
        >
          {t("statutes.citingDecisionsYearOutOfRange", {
            // Years, not quantities: no locale grouping.
            max: String(PROVISION_CITING_FILTER_LIMITS.yearMax),
            min: String(PROVISION_CITING_FILTER_LIMITS.yearMin),
          })}
        </p>
      )}
    </>
  );
};

type ProvisionCitationTarget = {
  anchorId: string;
  eli: string;
  jurisdiction: string;
  blocks: readonly Block[] | undefined;
};

export const useProvisionCitations = ({
  anchorId,
  eli,
  jurisdiction,
  blocks,
}: ProvisionCitationTarget) => {
  const counts = queryView(
    useQuery(statuteCitationCountsOptions({ eli, jurisdiction })),
  );
  const ready =
    counts.type === "items" && counts.items.status === "ready"
      ? counts.items
      : null;
  const row =
    ready === null
      ? undefined
      : provisionCitationForBlock(
          blocks === undefined
            ? null
            : { blocks, scheme: statuteAnchorSchemeFor(jurisdiction) },
          ready.provisions,
          anchorId,
        );
  const key = { anchor: row?.anchor ?? anchorId, eli, jurisdiction };
  const leadingQuery = useQuery(topCitingDecisionsOptions(key));
  const count =
    row !== undefined && row.decisionCount > 0 ? row.decisionCount : null;
  return {
    counts,
    key,
    leadingQuery,
    count,
    unread: ready !== null && count === null,
  };
};

export const ProvisionCitingDecisions = (
  props: ProvisionCitingDecisionsProps,
) => {
  const { counts, unread } = props.citations;
  const court = toSearchQuery(props.filters.citingCourt ?? "");
  const filters = readProvisionCitingSearch({
    ...props.filters,
    citingCourt: searchQueryParam(court),
  });
  const filtered =
    filters.citingCourt !== undefined || filters.citingYear !== undefined;
  return (
    <>
      {(counts.type === "error" ||
        (counts.type === "items" && counts.refetchError !== undefined)) && (
        <ReadRetry
          onRetry={() =>
            detached(counts.retry(), "statutes.citation-counts-retry")
          }
        />
      )}
      {(!unread || filtered) && (
        <CitingDecisionsList {...props} filters={filters} filtered={filtered} />
      )}
    </>
  );
};

/** Wait for the leading decisions before settling the order of the list. */
const CitingDecisionsList = ({
  citations: { key, count, leadingQuery },
  filtered,
  currentVersionValidFrom,
  filters,
  onFiltersChange,
}: ProvisionCitingDecisionsProps & { filtered: boolean }) => {
  const t = useTranslations();
  const format = useFormatter();
  const courtFieldRef = useRef<HTMLInputElement>(null);
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isPending,
    refetch,
  } = useInfiniteQuery(citingDecisionsInfiniteOptions(key, filters));
  // A filtered list keeps leading marks, but only matching rows belong in it.
  const pinLeading = !filtered;
  const loaded = optionalArray(data?.pages).flatMap((page) => page.items);
  const decisions = orderCitingDecisions({
    leading: optionalArray(leadingQuery.data),
    pinLeading,
    rest: loaded,
  });
  const listPending = isPending || (pinLeading && leadingQuery.isPending);
  const firstPage = data?.pages.at(0);
  const snapshot = firstPage?.snapshot;
  const empty =
    !listPending && !isError && !hasNextPage && decisions.length === 0;
  if (empty && !leadingQuery.isError && !filtered) {
    return null;
  }
  return (
    <ProvisionSection count={count} title={t("caseLaw.viewer.citedBy")}>
      <CitingDecisionsFilters
        courtFieldRef={courtFieldRef}
        filters={filters}
        onFiltersChange={onFiltersChange}
      />
      {snapshot?.type === "capped" && (
        <p className="text-muted-foreground text-xs">
          {t("statutes.citingDecisionsSnapshotCapped", {
            count: new Set(loaded.map((decision) => decision.decisionId)).size,
            limit: format.number(snapshot.limit),
          })}
        </p>
      )}
      {listPending && <CitingDecisionsLoader />}
      {isError && (
        <ReadRetry
          onRetry={() => detached(refetch(), "statutes.citing-decisions-retry")}
        />
      )}
      {/* Without the leading read the list still stands; it only loses its
          head until the retry brings it back. */}
      {leadingQuery.isError && (
        <ReadRetry
          onRetry={() =>
            detached(leadingQuery.refetch(), "statutes.leading-decisions-retry")
          }
        />
      )}
      {empty && filtered && (
        <CollectionEmpty
          filters={{
            active: filters.citingYear !== undefined,
            resultsAfterClear: "unknown",
            onClear: () =>
              onFiltersChange(
                readProvisionCitingSearch({
                  ...filters,
                  citingYear: undefined,
                }),
              ),
          }}
          elsewhere={null}
          layout="inline"
          noRecords=""
          search={{
            // The court field: the text filter the list was read with.
            query: toSearchQuery(filters.citingCourt ?? ""),
            onClear: () =>
              onFiltersChange(
                readProvisionCitingSearch({
                  ...filters,
                  citingCourt: undefined,
                }),
              ),
            field: courtFieldRef,
          }}
        />
      )}
      {!listPending && !isError && decisions.length > 0 && (
        <ul className="divide-border/60 m-0 flex list-none flex-col divide-y p-0">
          {decisions.map(({ decision, leading }) => (
            <li key={decision.decisionId}>
              <CitingDecisionItem
                currentVersionValidFrom={currentVersionValidFrom}
                decision={decision}
                leading={leading}
              />
            </li>
          ))}
        </ul>
      )}
      {hasNextPage && (
        <Button
          className="self-start"
          disabled={isFetchingNextPage}
          disabledReason={t("common.loading")}
          onClick={() =>
            detached(fetchNextPage(), "statutes.citing-decisions-more")
          }
          size="sm"
          variant="ghost"
        >
          {t("common.loadMore")}
        </Button>
      )}
    </ProvisionSection>
  );
};

const ReadRetry = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations();
  return (
    <RecoverableErrorStatus
      className="flex flex-col items-start gap-1"
      message={t("errors.actionFailed")}
      messageClassName="text-muted-foreground text-xs"
      actions={
        <Button onClick={onRetry} size="sm" variant="ghost">
          {t("common.retry")}
        </Button>
      }
    />
  );
};

const CitingDecisionsLoader = () => (
  <div aria-busy="true" className="flex flex-col gap-2">
    {[0, 1, 2].map((row) => (
      <Skeleton className="h-12 w-full" key={row} />
    ))}
  </div>
);
