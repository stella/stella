import { useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  AUDIT_ACTION,
  AUDIT_CHANGES_STATUS,
  AUDIT_PERFORMER_FILTER,
} from "@stll/api-contract/audit-log";
import type { AuditAction, AuditResource } from "@stll/api-contract/audit-log";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { ChevronDownIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { MiddleTruncate } from "@stll/ui/middle-truncate";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsPanel } from "@stll/ui/settings";
import { TruncatedText } from "@stll/ui/truncated-text";

import { CollectionEmpty } from "@/components/collection-empty";
import { CopyControl } from "@/components/copy-control";
import { DateRangeFilter } from "@/components/date-range-filter";
import { MatterRef } from "@/components/matter-ref";
import { MEMBER_CHOICE, MemberCombobox } from "@/components/member-combobox";
import type { MemberOption } from "@/components/member-combobox";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView, routeRowsPhase } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { formatFullTimestamp } from "@/lib/relative-time";
import { downloadFile } from "@/lib/utils";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";
import {
  ALL_PERFORMERS,
  AUDIT_LOG_PAGE_LIMIT,
  DEFAULT_PERFORMER_FILTER,
  groupAuditLogDays,
  groupAuditLogRuns,
  resolveAuditResourceTypeFilter,
  toPerformerChoice,
} from "@/routes/_protected.settings/-organization.audit-logs.logic";
import type {
  AuditLogRun,
  PerformerChoice,
} from "@/routes/_protected.settings/-organization.audit-logs.logic";
import {
  AuditChangeDetails,
  AuditChangeSummary,
} from "@/routes/_protected.settings/organization/-components/audit-change-details";
import {
  auditChangeRows,
  auditRecordedName,
} from "@/routes/_protected.settings/organization/-components/audit-change-details.logic";
import {
  AUDIT_ACTION_PROJECTIONS,
  AUDIT_RESOURCE_PROJECTIONS,
  findAuditSentence,
  isAuditAction,
  projectAuditResourceLabel,
} from "@/routes/_protected.settings/organization/-components/audit-display-projection";
import { auditPersonOptions } from "@/routes/_protected.settings/organization/-components/audit-person-options.logic";
import { toAuditLogDateRange } from "@/routes/_protected.settings/organization/-queries/audit-log-date-range";
import {
  auditLogOptions,
  type AuditLogsPageKey,
  type fetchAuditLogs,
} from "@/routes/_protected.settings/organization/-queries/audit-logs";

import {
  AuditLogDay,
  AuditLogFiltersLayout,
  AuditLogShell,
  AuditLogSkeletonDay,
} from "./-organization.audit-logs.pending";

function AuditPersonFilter({
  value,
  entries,
  onValueChange,
}: {
  value: MemberOption | null;
  entries: readonly AuditLogItem[] | undefined;
  onValueChange: (person: MemberOption | null) => void;
}) {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const organizationView = queryView(
    useQuery(organizationOptions(user.activeOrganizationId)),
  );
  const members =
    organizationView.type === "items" ? organizationView.items.members : [];
  const personOptions = auditPersonOptions({
    members: members.map((member) => ({
      email: member.user.email,
      image: member.user.image ?? null,
      name: member.user.name,
      userId: member.userId,
    })),
    entries,
    selected: value,
  });

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label variant="muted" htmlFor="audit-person-filter">
        {t("common.anonymizationLabels.person")}
      </Label>
      <MemberCombobox
        choice={{
          type: MEMBER_CHOICE.memberOrNone,
          noneLabel: t("settings.organization.auditLogsAnyone"),
        }}
        id="audit-person-filter"
        label={t("common.anonymizationLabels.person")}
        members={personOptions}
        onValueChange={(userId) =>
          onValueChange(
            personOptions.find((option) => option.userId === userId) ?? null,
          )
        }
        placeholder={t("settings.organization.auditLogsAnyone")}
        selectedFallback={value}
        value={value?.userId ?? null}
      />
      {organizationView.type === "pending" ? (
        <div className="sr-only">
          <QueryViewFeedback view={organizationView} />
        </div>
      ) : (
        <QueryViewFeedback view={organizationView} />
      )}
    </div>
  );
}

function AuditPerformerSelect({
  value,
  onValueChange,
}: {
  value: PerformerChoice;
  onValueChange: (choice: PerformerChoice) => void;
}) {
  const t = useTranslations();
  const choices = [
    {
      value: AUDIT_PERFORMER_FILTER.people,
      label: t("settings.organization.auditLogsPerformerPeople"),
    },
    {
      value: AUDIT_PERFORMER_FILTER.automations,
      label: t("settings.organization.auditLogsPerformerAutomations"),
    },
    {
      value: ALL_PERFORMERS,
      label: t("settings.organization.auditLogsPerformerAll"),
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label variant="muted" htmlFor="performer-select">
        {t("settings.organization.auditLogsPerformer")}
      </Label>
      <Select
        id="performer-select"
        items={choices}
        value={value}
        onValueChange={(val) => onValueChange(toPerformerChoice(val))}
      >
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** The actions the log can be narrowed to, in the order the list shows them. */
const AUDIT_ACTION_CHOICES = [
  {
    value: AUDIT_ACTION.CREATE,
    label: "settings.organization.auditLogsActionCreate",
  },
  {
    value: AUDIT_ACTION.UPDATE,
    label: "settings.organization.auditLogsActionUpdate",
  },
  {
    value: AUDIT_ACTION.DELETE,
    label: "settings.organization.auditLogsActionDelete",
  },
  {
    value: AUDIT_ACTION.DOWNLOAD,
    label: "settings.organization.auditLogsActionDownload",
  },
  {
    value: AUDIT_ACTION.EXECUTE,
    label: "settings.organization.auditLogsActionExecute",
  },
  { value: AUDIT_ACTION.ACCESS, label: "common.access" },
] as const;

function AuditActionSelect({
  value,
  onValueChange,
}: {
  value: AuditAction | null;
  onValueChange: (action: AuditAction | null) => void;
}) {
  const t = useTranslations();
  const choices = [
    { value: "all", label: t("settings.organization.auditLogsAllActions") },
    ...AUDIT_ACTION_CHOICES.map((choice) => ({
      value: choice.value,
      label: t(choice.label),
    })),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label variant="muted" htmlFor="action-select">
        {t("common.action")}
      </Label>
      <Select
        id="action-select"
        items={choices}
        value={value ?? "all"}
        onValueChange={(val) =>
          onValueChange(val !== null && isAuditAction(val) ? val : null)
        }
      >
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

type AuditRareFiltersProps = {
  action: AuditAction | null;
  onActionChange: (action: AuditAction | null) => void;
  onResourceTypeChange: (resourceType: string) => void;
  resourceType: string;
};

/** The filters few visits need; closed, the fold names the ones in force. */
function AuditRareFilters({
  action,
  onActionChange,
  onResourceTypeChange,
  resourceType,
}: AuditRareFiltersProps) {
  const t = useTranslations();
  const format = useFormatter();
  const actionLabel = AUDIT_ACTION_CHOICES.find(
    ({ value }) => value === action,
  )?.label;
  const typedResource = resourceType.trim();
  const inForce = [
    ...(actionLabel === undefined ? [] : [t(actionLabel)]),
    ...(typedResource === "" ? [] : [typedResource]),
  ];
  return (
    <SettingsFold
      label={t("settings.organization.auditLogsMoreFilters")}
      status={format.list(inForce)}
    >
      <div className="grid grid-cols-2 gap-2">
        <AuditActionSelect onValueChange={onActionChange} value={action} />
        <div className="flex min-w-0 flex-col gap-2">
          <Label variant="muted" htmlFor="resourceType-input">
            {t("settings.organization.auditLogsResourceType")}
          </Label>
          <Input
            id="resourceType-input"
            placeholder={t(
              "settings.organization.auditLogsResourceTypePlaceholder",
            )}
            value={resourceType}
            onChange={(event) => onResourceTypeChange(event.target.value)}
          />
        </div>
      </div>
    </SettingsFold>
  );
}

type AuditLogPagingProps = {
  busy: boolean;
  hasNext: boolean;
  hasPrevious: boolean;
  onNext: () => void;
  onPrevious: () => void;
};

/** The steps between pages; a log that fits on one page has none. */
function AuditLogPaging({
  busy,
  hasNext,
  hasPrevious,
  onNext,
  onPrevious,
}: AuditLogPagingProps) {
  const t = useTranslations();
  if (!hasNext && !hasPrevious) {
    return null;
  }
  return (
    <SettingsPanel>
      <div className="flex items-center justify-between">
        <Button
          disabled={!hasPrevious || busy}
          disabledReason={
            busy ? t("common.loading") : t("common.firstPageReached")
          }
          onClick={onPrevious}
          size="sm"
          variant="outline"
        >
          {t("common.previous")}
        </Button>
        <Button
          disabled={!hasNext || busy}
          disabledReason={
            busy ? t("common.loading") : t("common.lastPageReached")
          }
          onClick={onNext}
          size="sm"
          variant="outline"
        >
          {t("common.next")}
        </Button>
      </div>
    </SettingsPanel>
  );
}

export function AuditLogsPage() {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const cursor = cursors.at(-1);
  const [filterAction, setFilterAction] = useState<AuditAction | null>(null);
  const [filterResourceType, setFilterResourceType] = useState<string>("");
  const [filterPerson, setFilterPerson] = useState<MemberOption | null>(null);
  const [filterPerformer, setFilterPerformer] = useState<PerformerChoice>(
    DEFAULT_PERFORMER_FILTER,
  );
  const [filterFrom, setFilterFrom] = useState<string | null>(null);
  const [filterTo, setFilterTo] = useState<string | null>(null);

  const [exporting, setExporting] = useState(false);
  const dateRange = toAuditLogDateRange({
    from: filterFrom,
    to: filterTo,
  });
  const performer =
    filterPerformer === ALL_PERFORMERS ? undefined : filterPerformer;
  const resourceTypeFilter = resolveAuditResourceTypeFilter(
    filterResourceType,
    (resourceType) => t(AUDIT_RESOURCE_PROJECTIONS[resourceType]),
  );
  // Text that names no resource type matches no entry, so nothing is fetched.
  const matchesNothing = resourceTypeFilter.type === "unmatched";
  const filteredResourceType =
    resourceTypeFilter.type === "kind" ? resourceTypeFilter.kind : undefined;

  const handleFilterChange = <T,>(setter: (val: T) => void, val: T) => {
    setter(val);
    setCursors([]);
  };

  const queryParams: AuditLogsPageKey = {
    limit: AUDIT_LOG_PAGE_LIMIT,
    cursor,
    action: filterAction ?? undefined,
    resourceType: filteredResourceType,
    userId: filterPerson?.userId,
    performer,
    from: dateRange.from,
    toExclusive: dateRange.toExclusive,
  };

  const {
    data,
    error: queryError,
    isPending,
    isPlaceholderData,
    status,
    isFetching,
    refetch,
  } = useQuery({
    ...auditLogOptions({
      viewer: { userId: user.id, organizationId: user.activeOrganizationId },
      key: queryParams,
    }),
    enabled: !matchesNothing,
  });

  // A filter that matches nothing shows no page, not one cached for the same
  // key without the filter.
  const page = matchesNothing ? undefined : data;
  const phase = matchesNothing
    ? "rows"
    : routeRowsPhase({
        routeState: "loaded",
        isLoading: isPending,
        isPlaceholderData,
        keptRowCount: data?.items.length ?? 0,
      });
  const pagingDisabled = !matchesNothing && (isFetching || isPlaceholderData);

  let entries: AuditLogEntriesState | AuditLogFailure;
  if (matchesNothing) {
    entries = { type: "rows", items: [] };
  } else {
    switch (status) {
      case "pending":
        entries = { type: "pending", previousPageEmpty: false };
        break;
      case "error":
        entries = { type: "error", error: queryError, retry: refetch };
        break;
      case "success":
        entries =
          phase === "skeleton"
            ? { type: "pending", previousPageEmpty: true }
            : { type: "rows", items: data.items };
        break;
      default:
        status satisfies never;
        return panic("Unknown audit log query status");
    }
  }

  const handleNextPage = () => {
    const nextCursor = page?.nextCursor;
    if (nextCursor) {
      setCursors((previous) => [...previous, nextCursor]);
    }
  };

  const handlePrevPage = () => {
    setCursors((previous) => previous.slice(0, -1));
  };

  const handleExport = async () => {
    setExporting(true);
    const result = await Result.tryPromise({
      try: async () => {
        const cleanParams: Record<string, string> = {};
        if (filterAction !== null) {
          cleanParams["action"] = filterAction;
        }
        if (filteredResourceType !== undefined) {
          cleanParams["resourceType"] = filteredResourceType;
        }
        if (filterPerson) {
          cleanParams["userId"] = filterPerson.userId;
        }
        if (performer) {
          cleanParams["performer"] = performer;
        }
        if (dateRange.from) {
          cleanParams["from"] = dateRange.from;
        }
        if (dateRange.toExclusive) {
          cleanParams["toExclusive"] = dateRange.toExclusive;
        }

        const response = await api["audit-logs"].export.get({
          query: cleanParams,
        });

        return unwrapApiResponse(response);
      },
      catch: (error) => error,
    });

    setExporting(false);

    if (Result.isError(result)) {
      notifyUserError(
        result.error,
        APIError.is(result.error) && result.error.status === 413
          ? t("settings.organization.auditLogsExportTooLarge")
          : t("settings.organization.auditLogsExportFailed"),
      );
      return;
    }

    if (result.value) {
      const blob = new Blob([result.value], {
        type: "text/csv;charset=utf-8;",
      });
      downloadFile(blob, "audit-logs.csv");
    }
  };

  const handleExportClick = () => {
    detached(
      handleExport().catch((error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "AuditLogsPage.handleExportClick:failure",
          scope: {
            type: "handler",
            handlerId: "AuditLogsPage.handleExportClick:failure",
          },
        });
        notifyUserError(
          error,
          t("settings.organization.auditLogsExportFailed"),
        );
      }),
      "settings-organization-audit-logs.export",
    );
  };

  const clearFilters = () => {
    setFilterAction(null);
    setFilterResourceType("");
    setFilterPerson(null);
    setFilterPerformer(DEFAULT_PERFORMER_FILTER);
    setFilterFrom(null);
    setFilterTo(null);
    setCursors([]);
  };
  // The log opens on people, so that choice alone narrows nothing.
  const isNarrowed =
    filterAction !== null ||
    filterResourceType.trim() !== "" ||
    filterPerson !== null ||
    filterPerformer === AUDIT_PERFORMER_FILTER.automations ||
    filterFrom !== null ||
    filterTo !== null;

  return (
    <AuditLogShell
      log={
        entries.type === "error"
          ? { type: "failure", feedback: <QueryViewFeedback view={entries} /> }
          : {
              type: "entries",
              entries: (
                <AuditLogEntries
                  empty={
                    <CollectionEmpty
                      filters={{ active: isNarrowed, onClear: clearFilters }}
                      layout="list"
                      noRecords={t(
                        filterPerformer === ALL_PERFORMERS
                          ? "settings.organization.auditLogsEmpty"
                          : "settings.organization.auditLogsEmptyPeople",
                      )}
                      search={null}
                    />
                  }
                  state={entries}
                />
              ),
            }
      }
      exportAction={
        <Button
          disabled={exporting || matchesNothing}
          disabledReason={
            exporting
              ? t("settings.organization.auditLogsExporting")
              : t("workspaces.views.noFilterResults")
          }
          loading={exporting}
          onClick={handleExportClick}
          variant="outline"
        >
          {exporting
            ? t("settings.organization.auditLogsExporting")
            : t("settings.organization.auditLogsExport")}
        </Button>
      }
      filters={
        <>
          <AuditLogFiltersLayout>
            <AuditPersonFilter
              entries={page?.items}
              onValueChange={(person) =>
                handleFilterChange(setFilterPerson, person)
              }
              value={filterPerson}
            />
            <AuditPerformerSelect
              onValueChange={(choice) =>
                handleFilterChange(setFilterPerformer, choice)
              }
              value={filterPerformer}
            />
            <DateRangeFilter
              className="col-span-2"
              orientation="horizontal"
              variant="field"
              from={filterFrom}
              to={filterTo}
              onFromChange={(date) => handleFilterChange(setFilterFrom, date)}
              onToChange={(date) => handleFilterChange(setFilterTo, date)}
            />
          </AuditLogFiltersLayout>
          <AuditRareFilters
            action={filterAction}
            onActionChange={(action) =>
              handleFilterChange(setFilterAction, action)
            }
            onResourceTypeChange={(resourceType) =>
              handleFilterChange(setFilterResourceType, resourceType)
            }
            resourceType={filterResourceType}
          />
        </>
      }
      paging={
        <AuditLogPaging
          busy={pagingDisabled}
          hasNext={Boolean(page?.nextCursor)}
          hasPrevious={cursors.length > 0}
          onNext={handleNextPage}
          onPrevious={handlePrevPage}
        />
      }
      phase={phase}
    />
  );
}

type AuditLogPage = Awaited<ReturnType<typeof fetchAuditLogs>>;
type AuditLogItem = AuditLogPage["items"][number];

type AuditLogFailure = Extract<
  QueryView<AuditLogPage, Error>,
  { type: "error" }
>;

type AuditLogEntriesState =
  | { type: "pending"; previousPageEmpty: boolean }
  | { type: "rows"; items: readonly AuditLogItem[] };

function AuditLogEntries({
  empty,
  state,
}: {
  /** What stands in place of the entries when there are none. */
  empty: ReactElement;
  state: AuditLogEntriesState;
}) {
  const format = useFormatter();

  switch (state.type) {
    case "pending":
      return (
        <AuditLogSkeletonDay rows={state.previousPageEmpty ? 1 : undefined} />
      );
    case "rows":
      if (state.items.length === 0) {
        return empty;
      }
      return groupAuditLogDays(state.items, ({ createdAt }) =>
        format.dateTime(new Date(createdAt).getTime(), { dateStyle: "long" }),
      ).map(({ day, entries }) => (
        <AuditLogDay date={day} key={day}>
          {groupAuditLogRuns(entries).map((run) => (
            <AuditLogRow key={run[0].id} run={run} />
          ))}
        </AuditLogDay>
      ));
    default:
      state satisfies never;
      return panic("Unknown audit log entries state");
  }
}

/** Whether the row says what changed: an entry without changes does not. */
const showsChanges = ({
  changes,
  changesStatus,
}: Pick<AuditLogItem, "changes" | "changesStatus">) =>
  changesStatus !== AUDIT_CHANGES_STATUS.visible ||
  auditChangeRows(changes).length > 0;

/** One row: what was done, by whom and when; opened, every entry behind it. */
export function AuditLogRow({ run }: { run: AuditLogRun<AuditLogItem> }) {
  const t = useTranslations();
  const format = useFormatter();
  // The log lists the latest entry first.
  const [latest] = run;
  const earliest = run.at(-1) ?? latest;
  const isRepeated = run.length > 1;

  return (
    <li className="min-w-0">
      <Collapsible>
        <CollapsibleTrigger
          render={
            <Button
              className="group/entry block w-full"
              focusRing="inside"
              variant="plain"
            />
          }
        >
          <span className="hover:bg-muted/50 flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-start">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-foreground text-sm font-medium wrap-anywhere">
                <AuditActionSentence log={latest} />
              </span>
              <span className="text-muted-foreground flex min-w-0 flex-wrap gap-x-2 text-xs">
                <span className="wrap-anywhere">
                  <bdi>{latest.actor}</bdi>
                </span>
                {latest.performerType === "service" && (
                  <span>
                    {t("workspaces.overview.activity.filters.automation")}
                  </span>
                )}
                {isRepeated ? (
                  <span>
                    {t("settings.organization.auditLogsRepeated", {
                      count: run.length,
                    })}
                  </span>
                ) : (
                  <AuditChangeSummary
                    action={latest.action}
                    changes={latest.changes}
                    changesStatus={latest.changesStatus}
                  />
                )}
              </span>
            </span>
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {isRepeated
                ? format.dateTimeRange(
                    new Date(earliest.createdAt),
                    new Date(latest.createdAt),
                    {
                      timeStyle: "short",
                    },
                  )
                : format.dateTime(new Date(latest.createdAt), {
                    timeStyle: "short",
                  })}
            </span>
            <ChevronDownIcon
              aria-hidden="true"
              className="text-muted-foreground size-4 shrink-0 transition-transform group-data-panel-open/entry:rotate-180 motion-reduce:transition-none"
            />
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-3 px-4 pt-2 pb-4 text-xs">
            <DetailsGrid labelWidth="md" variant="list">
              <DetailsItem
                label={t("settings.organization.auditLogsResourceType")}
              >
                <AuditResourceLabel
                  action={latest.action}
                  resource={latest.resource}
                />
              </DetailsItem>
              <DetailsItem
                label={t("settings.organization.auditLogsResourceId")}
              >
                <bdi className="font-mono wrap-anywhere">
                  {latest.resourceId}
                </bdi>
              </DetailsItem>
              <DetailsItem label={t("settings.organization.auditLogsActorId")}>
                <bdi className="font-mono wrap-anywhere">{latest.userId}</bdi>
              </DetailsItem>
              {!isRepeated && (
                <>
                  <DetailsItem label={t("settings.organization.auditLogsTime")}>
                    {formatFullTimestamp(latest.createdAt)}
                  </DetailsItem>
                  <DetailsItem
                    label={t("settings.organization.auditLogsEntryId")}
                  >
                    <bdi className="font-mono wrap-anywhere">{latest.id}</bdi>
                  </DetailsItem>
                </>
              )}
            </DetailsGrid>
            {isRepeated ? (
              <AuditLogRunEntries run={run} />
            ) : (
              showsChanges(latest) && (
                <AuditChangeDetails
                  changes={latest.changes}
                  changesStatus={latest.changesStatus}
                />
              )
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

/** How many of a repeated row's entries it lists before it is asked for all. */
const RUN_ENTRIES_SHOWN = 5;

/**
 * The entries behind a repeated row, a line for each: its time (the day
 * stands over the row already), its id, and what it changed. The columns are
 * those of the facts the entries share.
 */
function AuditLogRunEntries({ run }: { run: AuditLogRun<AuditLogItem> }) {
  const t = useTranslations();
  const format = useFormatter();
  const [showsAll, setShowsAll] = useState(false);
  return (
    <div className="flex flex-col items-start gap-2">
      <ul className="flex w-full flex-col gap-1">
        {(showsAll ? run : run.slice(0, RUN_ENTRIES_SHOWN)).map((log) => (
          <li
            className="group/run-entry grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-4 gap-y-2"
            key={log.id}
          >
            <span className="text-sm tabular-nums">
              {format.dateTime(new Date(log.createdAt), {
                timeStyle: "medium",
              })}
            </span>
            <span className="text-muted-foreground flex min-w-0 items-center gap-1 font-mono text-xs">
              <span className="sr-only">
                {t("settings.organization.auditLogsEntryId")}
              </span>
              <MiddleTruncate value={log.id} />
              <CopyControl
                className="opacity-0 group-hover/run-entry:opacity-100 focus-visible:opacity-100 data-copied:opacity-100 pointer-coarse:opacity-100"
                iconOnly
                label={t("settings.organization.auditLogsCopyEntryId")}
                size="icon-xs"
                text={log.id}
                tooltip={t("settings.organization.auditLogsCopyEntryId")}
                variant="ghost"
              />
            </span>
            {showsChanges(log) && (
              <div className="col-span-full min-w-0">
                <AuditChangeDetails
                  changes={log.changes}
                  changesStatus={log.changesStatus}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
      {run.length > RUN_ENTRIES_SHOWN && (
        // Stays as Show less, so the focus has a place to be.
        <Button
          aria-expanded={showsAll}
          className="-ms-2.5"
          onClick={() => setShowsAll((shown) => !shown)}
          size="sm"
          variant="ghost"
        >
          {showsAll
            ? t("common.showLess")
            : t("settings.organization.auditLogsShowAll", {
                count: run.length,
              })}
        </Button>
      )}
    </div>
  );
}

const renderName = (name: ReactNode) => <bdi>{name}</bdi>;

/** What was done, as one sentence; it names the item when the entry does. */
export function AuditActionSentence({
  log: { action, changes, resource },
}: {
  log: Pick<AuditLogItem, "action" | "changes" | "resource">;
  // Explicit ReactNode: `t.rich` widens the inferred return to a type
  // containing React 19's Promise<AwaitedReactNode> member, which
  // promise-function-async would otherwise flag on this sync component.
}): ReactNode {
  const t = useTranslations();
  const name = resource.name ?? auditRecordedName(changes);
  const sentence = findAuditSentence(action, resource.kind);
  if (sentence !== undefined) {
    return name !== null && "named" in sentence
      ? t.rich(sentence.named, { item: renderName, name })
      : t(sentence.plain);
  }

  const kind =
    resource.kind === "unknown"
      ? t("settings.organization.auditLogsUnknownResource")
      : t(AUDIT_RESOURCE_PROJECTIONS[resource.kind]);
  const item =
    name === null
      ? kind
      : t("settings.organization.auditLogsNamedResource", { kind, name });
  if (isAuditAction(action)) {
    return t(AUDIT_ACTION_PROJECTIONS[action], { resource: item });
  }
  // Keep the recorded action visible so retired or newer actions stay
  // distinguishable in the log.
  return (
    <>
      {t("settings.organization.auditLogsSentenceActivity", {
        resource: item,
      })}{" "}
      <bdi className="text-muted-foreground font-mono">{action}</bdi>
    </>
  );
}

export function AuditResourceLabel({
  action,
  resource,
}: {
  action: string;
  resource: AuditLogResource;
}) {
  const label = useAuditResourceLabel(action, resource);
  const content =
    resource.available &&
    resource.kind === "workspace" &&
    resource.name !== null ? (
      <MatterRef
        className="font-medium hover:underline focus-visible:underline"
        matter={{ id: resource.id, color: resource.color, name: resource.name }}
      />
    ) : (
      <TruncatedText className="font-medium" render={<bdi />}>
        {label}
      </TruncatedText>
    );

  return (
    <div className="min-w-0">
      {content}
      {resource.kind === "unknown" && (
        <bdi className="text-muted-foreground font-mono">
          {resource.rawKind}
        </bdi>
      )}
    </div>
  );
}

type AuditLogResource = AuditResource;

function useAuditResourceLabel(action: string, resource: AuditLogResource) {
  const t = useTranslations();
  if (resource.kind === "unknown") {
    return t("settings.organization.auditLogsUnknownResource");
  }
  return projectAuditResourceLabel({
    action,
    resource,
    deletedLabel: (kind) =>
      t("settings.organization.auditLogsDeletedResource", { kind }),
    kind: t(AUDIT_RESOURCE_PROJECTIONS[resource.kind]),
    unavailableLabel: (kind) =>
      t("settings.organization.auditLogsUnavailableResource", { kind }),
  });
}
