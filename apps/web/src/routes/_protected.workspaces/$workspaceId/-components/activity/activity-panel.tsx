import {
  createContext,
  Suspense,
  use,
  useDeferredValue,
  useState,
} from "react";
import type { ReactNode } from "react";

import {
  useInfiniteQuery,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { Temporal } from "@stll/time";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useDebouncedCallback, useLatestCallback } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import {
  AiActionIcon,
  ChevronDownIcon,
  DownloadIcon,
  LandmarkIcon,
  LanguagesIcon,
  ListChecksIcon,
  ListFilterIcon,
  MailIcon,
  UsersIcon,
  WorkflowIcon,
} from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  Sheet,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { DateRangeFilter } from "@/components/date-range-filter";
import { DocumentIcon } from "@/components/document-icon";
import { FileThumbnail } from "@/components/file-thumbnail";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { PersonMentionLabel } from "@/components/person-mention-label";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { exportBlob } from "@/lib/files/export-blob";
import {
  FULL_DATE_LONG_TIME_FORMAT,
  MEDIUM_DATE_SHORT_TIME_FORMAT,
} from "@/lib/relative-time";
import { isFileDisplayable } from "@/lib/types";
import { downloadFile } from "@/lib/utils";
import {
  DEFAULT_MATTER_ACTIVITY_FILTERS,
  exportOverviewActivity,
  MATTER_ACTIVITY_ACTIONS,
  MATTER_ACTIVITY_CATEGORIES,
  type MatterActivityAction,
  type MatterActivityActor,
  type MatterActivityCategory,
  type MatterActivityFilters,
  type MatterActivityItem,
  overviewActivityActorsOptions,
  overviewActivityOptions,
} from "@/lib/workspaces/queries";

import type { ActivityGroup } from "./activity-panel.logic";
import {
  activityDayKey,
  CHANGED_FIELD_LABEL_KEYS,
  COMMENT_CHANGE_LABEL_KEYS,
  groupActivityItems,
  resolveSelectedActivityGroup,
  resolveVisibleActivityTriggerType,
  ROW_ACTION_LABEL_KEYS,
  TARGET_LABEL_KEYS,
  toMatterActivityDatePickerValues,
  toMatterActivityDateRange,
  toSingleActivityGroup,
} from "./activity-panel.logic";

type ActivityPanelProps = { workspaceId: string };

/** The matter whose activity is shown; file thumbnails are served per matter. */
export const ActivityWorkspaceContext = createContext<string | null>(null);

type ActivityDay = [ActivityGroup, ...ActivityGroup[]];

const groupActivityDays = (groups: ActivityGroup[]): ActivityDay[] => {
  const result = new Map<string, ActivityDay>();
  for (const group of groups) {
    const key = activityDayKey(group.items[0].activityAt);
    const dayGroups = result.get(key);
    if (dayGroups) {
      dayGroups.push(group);
      continue;
    }
    result.set(key, [group]);
  }
  return [...result.values()];
};

const categoryLabelKeys = {
  all: "workspaces.overview.activity.filters.all",
  automation: "workspaces.overview.activity.filters.automation",
  court: "workspaces.overview.activity.filters.court",
  correspondence: "correspondence.title",
  documents: "workspaces.overview.activity.filters.documents",
  matter: "workspaces.overview.activity.filters.matter",
  tasks: "workspaces.overview.activity.filters.tasks",
  team: "workspaces.overview.activity.filters.team",
} as const satisfies Record<MatterActivityCategory, TranslationKey>;

const actionLabelKeys = {
  add: "workspaces.overview.activity.actorActions.added",
  all: "common.all",
  cancel: "workspaces.overview.activity.actorActions.cancelled",
  create: "workspaces.overview.activity.actorActions.created",
  delete: "workspaces.overview.activity.actorActions.deleted",
  execute: "workspaces.overview.activity.actorActions.executed",
  remove: "workspaces.overview.activity.actorActions.removed",
  review: "workspaces.overview.activity.actorActions.reviewed",
  update: "workspaces.overview.activity.actorActions.updated",
} as const satisfies Record<MatterActivityAction, TranslationKey>;

const advancedFilterCount = (filters: MatterActivityFilters) =>
  [
    filters.action !== "all",
    filters.actorId !== null,
    filters.from !== null,
    filters.toExclusive !== null,
  ].filter(Boolean).length;

/** As tall with its controls as without them, so nothing below moves. */
const ACTIVITY_HEADING_ROW_CLASS =
  "mb-2.5 flex min-h-7 flex-wrap items-center justify-between gap-2 ps-1";

const ActivityHeading = () => {
  const t = useTranslations();
  return (
    <Heading level={2} variant="label" id="matter-activity-heading">
      {t("workspaces.overview.activity.title")}
    </Heading>
  );
};

export const ActivityPanel = ({ workspaceId }: ActivityPanelProps) => (
  <section aria-labelledby="matter-activity-heading">
    <Suspense
      fallback={
        <>
          <div className={ACTIVITY_HEADING_ROW_CLASS}>
            <ActivityHeading />
          </div>
          <ActivityTimelineSkeleton />
        </>
      }
    >
      <ActivityContent workspaceId={workspaceId} />
    </Suspense>
  </section>
);

const ActivityContent = ({ workspaceId }: ActivityPanelProps) => {
  const t = useTranslations();
  const [filters, setFilters] = useState<MatterActivityFilters>(
    DEFAULT_MATTER_ACTIVITY_FILTERS,
  );
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const deferredFilters = useDeferredValue(filters);
  const { from: fromDate, to: toDate } =
    toMatterActivityDatePickerValues(filters);
  const isFilterPending = filters !== deferredFilters;
  const heading = (
    <div className={ACTIVITY_HEADING_ROW_CLASS}>
      <ActivityHeading />
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <ActivityAdvancedFilters
          filters={filters}
          fromDate={fromDate}
          onFiltersChange={(nextFilters) => {
            setSelectedGroupId(null);
            setFilters(nextFilters);
          }}
          onFromDateChange={(value) => {
            const range = toMatterActivityDateRange({
              from: value,
              to: toDate,
            });
            setSelectedGroupId(null);
            setFilters((current) => ({ ...current, ...range }));
          }}
          onToDateChange={(value) => {
            const range = toMatterActivityDateRange({
              from: fromDate,
              to: value,
            });
            setSelectedGroupId(null);
            setFilters((current) => ({ ...current, ...range }));
          }}
          toDate={toDate}
          workspaceId={workspaceId}
        />
        <ActivityExportMenu filters={filters} workspaceId={workspaceId} />
        <Menu>
          <MenuTrigger
            aria-label={t("workspaces.overview.activity.filterLabel")}
            className="h-7 gap-1.5 [@media(any-pointer:coarse)]:h-11"
            render={<Button size="sm" variant="ghost" />}
          >
            {t(categoryLabelKeys[filters.category])}
            <ChevronDownIcon className="size-3" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup value={filters.category}>
              {MATTER_ACTIVITY_CATEGORIES.map((value) => (
                <MenuRadioItem
                  key={value}
                  onClick={() => {
                    setSelectedGroupId(null);
                    setFilters((current) => ({
                      ...current,
                      category: value,
                    }));
                  }}
                  value={value}
                >
                  {t(categoryLabelKeys[value])}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
  return (
    <ActivityTimeline
      heading={heading}
      filters={deferredFilters}
      isFilterPending={isFilterPending}
      onSelectedGroupChange={setSelectedGroupId}
      selectedGroupId={selectedGroupId}
      workspaceId={workspaceId}
    />
  );
};

const ActivityAdvancedFilters = ({
  filters,
  fromDate,
  onFiltersChange,
  onFromDateChange,
  onToDateChange,
  toDate,
  workspaceId,
}: {
  filters: MatterActivityFilters;
  fromDate: string | null;
  onFiltersChange: (filters: MatterActivityFilters) => void;
  onFromDateChange: (value: string | null) => void;
  onToDateChange: (value: string | null) => void;
  toDate: string | null;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const [open, setOpen] = useState(false);
  const [actorSearch, setActorSearch] = useState("");
  const [selectedActorDetails, setSelectedActorDetails] =
    useState<MatterActivityActor | null>(null);
  const debouncedSetActorSearch = useDebouncedCallback(setActorSearch, 300);
  const actorsQuery = useInfiniteQuery({
    ...overviewActivityActorsOptions({
      organizationId,
      search: actorSearch,
      workspaceId,
    }),
    enabled: open,
  });
  const actors = actorsQuery.data
    ? actorsQuery.data.pages.flatMap((page) => page.items)
    : [];
  const selectedActor =
    actors.find(({ id }) => id === filters.actorId) ??
    (selectedActorDetails?.id === filters.actorId
      ? selectedActorDetails
      : null) ??
    (filters.actorId === null
      ? null
      : {
          deletedAt: null,
          id: filters.actorId,
          image: null,
          name: null,
        });
  let actorEmptyLabel = t("common.noResults");
  if (actorsQuery.isPending || actorsQuery.isFetching) {
    actorEmptyLabel = t("common.loading");
  }
  if (actorsQuery.error) {
    actorEmptyLabel = t("common.unexpectedError");
  }
  const activeFilterCount = advancedFilterCount(filters);

  return (
    <Popover
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          debouncedSetActorSearch.cancel();
          setActorSearch("");
        }
      }}
      open={open}
    >
      <PopoverTrigger
        render={
          <Button
            aria-label={t("common.filter")}
            className="h-7 gap-1.5 [@media(any-pointer:coarse)]:h-11"
            size="sm"
            variant="ghost"
          />
        }
      >
        <ListFilterIcon className="size-3.5" />
        {activeFilterCount > 0
          ? t("workspaces.views.filtersWithCount", {
              count: activeFilterCount,
            })
          : t("common.filter")}
      </PopoverTrigger>
      <PopoverPanel align="end" className="w-80">
        <div className="space-y-1.5">
          <Label htmlFor="matter-activity-action" variant="muted">
            {t("common.actions")}
          </Label>
          <Select<MatterActivityAction>
            onValueChange={(action) => {
              if (action) {
                onFiltersChange({ ...filters, action });
              }
            }}
            value={filters.action}
          >
            <SelectTrigger id="matter-activity-action" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {MATTER_ACTIVITY_ACTIONS.map((action) => (
                <SelectItem
                  key={action}
                  label={t(actionLabelKeys[action])}
                  value={action}
                >
                  {t(actionLabelKeys[action])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="matter-activity-actor" variant="muted">
            {t("workspaces.overview.activity.list.actor")}
          </Label>
          <Combobox<MatterActivityActor>
            filter={null}
            items={actors}
            itemToStringLabel={(actor) =>
              actor.name ?? t("workspaces.overview.activity.list.actor")
            }
            onValueChange={(actor) => {
              setSelectedActorDetails(actor);
              onFiltersChange({ ...filters, actorId: actor?.id ?? null });
            }}
            onInputValueChange={(value) =>
              debouncedSetActorSearch(value.trim())
            }
            value={selectedActor}
          >
            <ComboboxInput
              id="matter-activity-actor"
              placeholder={t("common.all")}
              showClear
              size="sm"
              triggerLabel={t("common.showOptions")}
              clearLabel={t("common.clearSelection")}
            />
            <ComboboxPopup>
              <ComboboxList>
                {actors.map((actor) => (
                  <ComboboxItem key={actor.id} value={actor}>
                    <BidiText>
                      {actor.name ??
                        t("workspaces.overview.activity.list.actor")}
                    </BidiText>
                  </ComboboxItem>
                ))}
              </ComboboxList>
              <ComboboxEmpty>{actorEmptyLabel}</ComboboxEmpty>
              {actorsQuery.hasNextPage && (
                <Button
                  className="m-1 min-h-11"
                  disabled={actorsQuery.isFetchingNextPage}
                  disabledReason={t("common.loading")}
                  onClick={() => {
                    const request = actorsQuery
                      .fetchNextPage()
                      .then((result) => {
                        if (result.isError) {
                          getAnalytics().captureError(result.error, {
                            fingerprintKey: "ActivityAdvancedFilters:failure",
                            scope: {
                              type: "handler",
                              handlerId: "ActivityAdvancedFilters:failure",
                            },
                          });
                          notifyUserError(
                            result.error,
                            t("errors.actionFailed"),
                            {
                              description: userErrorFromThrown(
                                result.error,
                                t("common.unexpectedError"),
                              ),
                            },
                          );
                        }
                        return result;
                      })
                      .catch((error: unknown) => {
                        getAnalytics().captureError(error, {
                          fingerprintKey: "ActivityAdvancedFilters:failure-2",
                          scope: {
                            type: "handler",
                            handlerId: "ActivityAdvancedFilters:failure-2",
                          },
                        });
                        notifyUserError(error, t("errors.actionFailed"), {
                          description: userErrorFromThrown(
                            error,
                            t("common.unexpectedError"),
                          ),
                        });
                      });
                    detached(request, "activity-panel.fetch-actors");
                  }}
                  size="sm"
                  variant="ghost"
                >
                  {actorsQuery.isFetchingNextPage
                    ? t("common.loading")
                    : t("common.loadMore")}
                </Button>
              )}
            </ComboboxPopup>
          </Combobox>
        </div>
        <DateRangeFilter
          from={fromDate}
          to={toDate}
          fromLabel={t("workspaces.filters.from")}
          toLabel={t("workspaces.filters.to")}
          onFromChange={onFromDateChange}
          onToChange={onToDateChange}
        />
        <Button
          className="w-full"
          disabled={activeFilterCount === 0 && filters.category === "all"}
          disabledReason={t("common.noFiltersToClear")}
          onClick={() => {
            onFromDateChange(null);
            onToDateChange(null);
            onFiltersChange(DEFAULT_MATTER_ACTIVITY_FILTERS);
          }}
          size="sm"
          variant="ghost"
        >
          {t("workspaces.filters.clearAll")}
        </Button>
      </PopoverPanel>
    </Popover>
  );
};

const ActivityExportMenu = ({
  filters,
  workspaceId,
}: {
  filters: MatterActivityFilters;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const [exporting, setExporting] = useState(false);

  const exportActivity = async (format: "csv" | "json") => {
    setExporting(true);
    const result = await Result.tryPromise({
      try: async () =>
        await exportOverviewActivity({
          filters,
          format,
          signal: AbortSignal.timeout(30_000),
          workspaceId,
        }),
      catch: (error) => error,
    });
    setExporting(false);
    if (Result.isError(result)) {
      getAnalytics().captureError(result.error, {
        fingerprintKey: "ActivityExportMenu.exportActivity:failure",
        scope: { type: "handler", handlerId: `activity-export.${format}` },
      });
      notifyUserError(
        result.error,
        APIError.is(result.error) && result.error.status === 413
          ? t("settings.organization.auditLogsExportTooLarge")
          : t("workspaces.views.exportFailed"),
      );
      return;
    }

    downloadFile(
      exportBlob(format, result.value),
      `matter-activity.${format}`,
      "non-word",
    );
  };

  const startExport = (format: "csv" | "json") => {
    detached(
      exportActivity(format).catch((error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "ActivityExportMenu.startExport:failure",
          scope: { type: "handler", handlerId: `activity-export.${format}` },
        });
        notifyUserError(error, t("workspaces.views.exportFailed"));
      }),
      "activity-panel.export",
    );
  };

  return (
    <Menu>
      <MenuTrigger
        aria-label={t("common.download")}
        disabled={exporting}
        render={<Button size="icon-xs" variant="ghost" />}
      >
        <DownloadIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => startExport("csv")}>
          {t("workspaces.views.exportCsv")}
        </MenuItem>
        <MenuItem onClick={() => startExport("json")}>
          {t("clauses.exportAsJson")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};

const ActivityTimeline = ({
  filters,
  heading,
  isFilterPending,
  onSelectedGroupChange,
  selectedGroupId,
  workspaceId,
}: {
  filters: MatterActivityFilters;
  heading: ReactNode;
  isFilterPending: boolean;
  onSelectedGroupChange: (groupId: string | null) => void;
  selectedGroupId: string | null;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const query = useSuspenseInfiniteQuery(
    overviewActivityOptions({
      viewer: { userId: user.id, organizationId: user.activeOrganizationId },
      filters,
      workspaceId,
    }),
  );
  if (
    !isFilterPending &&
    filters.category === "all" &&
    advancedFilterCount(filters) === 0 &&
    query.isSuccess &&
    !query.hasNextPage &&
    query.data.pages.every((page) => page.items.length === 0)
  ) {
    return (
      <>
        <div className={ACTIVITY_HEADING_ROW_CLASS}>
          <ActivityHeading />
        </div>
        <div className={ACTIVITY_SURFACE_CLASS}>
          <p className="text-muted-foreground px-4 py-4 text-sm">
            {t("workspaces.overview.activity.empty")}
          </p>
        </div>
      </>
    );
  }
  const items = query.data.pages.flatMap((page) => page.items);
  const groups = groupActivityItems(items);
  const days = groupActivityDays(groups);
  const selectedGroup = resolveSelectedActivityGroup(groups, selectedGroupId);
  const onSelectGroup = (group: ActivityGroup) => {
    onSelectedGroupChange(group.id);
  };
  const loadEarlier = () => {
    const request = query
      .fetchNextPage()
      .then((result) => {
        if (result.isError) {
          // The resolved error result reaches the user through the same toast
          // as a rejection, so it is captured here too; the `.catch` below only
          // sees a rejected request.
          getAnalytics().captureError(result.error, {
            fingerprintKey: "ActivityTimeline.loadEarlier:failure",
            scope: {
              type: "handler",
              handlerId: "ActivityTimeline.loadEarlier:failure",
            },
          });
          notifyUserError(result.error, t("errors.actionFailed"), {
            description: userErrorFromThrown(
              result.error,
              t("common.unexpectedError"),
            ),
          });
        }
        return result;
      })
      .catch((error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "ActivityTimeline.loadEarlier:failure-2",
          scope: {
            type: "handler",
            handlerId: "ActivityTimeline.loadEarlier:failure-2",
          },
        });
        notifyUserError(error, t("errors.actionFailed"), {
          description: userErrorFromThrown(error, t("common.unexpectedError")),
        });
      });
    detached(request, "activity-panel.fetch-next-page");
  };

  let activityContent: ReactNode;
  if (days.length === 0 && query.isError) {
    activityContent = (
      <QueryViewFeedback
        view={{ type: "error", error: query.error, retry: query.refetch }}
      />
    );
  } else if (days.length === 0) {
    activityContent = (
      <p className="text-muted-foreground px-4 py-8 text-center text-sm">
        {t("common.noResults")}
      </p>
    );
  } else {
    activityContent = (
      <div>
        {days.map((dayGroups) => (
          <div
            className="[&:first-child>time]:border-t-0"
            key={activityDayKey(dayGroups[0].items[0].activityAt)}
          >
            <TimelineDateMarker activityAt={dayGroups[0].items[0].activityAt} />
            {dayGroups.map((group) => (
              <ActivityRunRow
                group={group}
                key={group.id}
                onSelectGroup={onSelectGroup}
              />
            ))}
          </div>
        ))}
        {query.hasNextPage && (
          <ActivityLoadSentinel
            hasError={query.isFetchNextPageError}
            isFetching={query.isFetchingNextPage}
            onLoadEarlier={loadEarlier}
          />
        )}
      </div>
    );
  }

  return (
    <ActivityWorkspaceContext value={workspaceId}>
      {heading}
      <div
        aria-busy={isFilterPending}
        className={cn(
          ACTIVITY_SURFACE_CLASS,
          isFilterPending
            ? "opacity-60 transition-opacity duration-150"
            : "opacity-100 transition-opacity duration-150",
        )}
      >
        {activityContent}
      </div>
      <ActivityDetailsSheet
        group={selectedGroup}
        onOpenChange={(open) => {
          if (!open) {
            onSelectedGroupChange(null);
          }
        }}
        workspaceId={workspaceId}
      />
    </ActivityWorkspaceContext>
  );
};

type ActivityLoadSentinelProps = {
  hasError: boolean;
  isFetching: boolean;
  onLoadEarlier: () => void;
};

type ObserveActivityIntersectionOptions = {
  node: HTMLSpanElement;
  onIntersect: () => void;
};

const observeActivityIntersection = ({
  node,
  onIntersect,
}: ObserveActivityIntersectionOptions) => {
  const observer = new IntersectionObserver((entries) => {
    if (!entries.at(-1)?.isIntersecting) {
      return;
    }
    observer.disconnect();
    onIntersect();
  });
  observer.observe(node);
  return () => observer.disconnect();
};

const ActivityLoadSentinel = ({
  hasError,
  isFetching,
  onLoadEarlier,
}: ActivityLoadSentinelProps) => {
  const t = useTranslations();
  const loadEarlier = useLatestCallback(onLoadEarlier);
  const sentinelRef = (node: HTMLSpanElement | null) => {
    if (!node || hasError || isFetching) {
      return undefined;
    }
    return observeActivityIntersection({
      node,
      onIntersect: loadEarlier,
    });
  };

  if (hasError) {
    return (
      <Button
        className="m-2 min-h-11"
        disabled={isFetching}
        disabledReason={t("workspaces.overview.activity.loading")}
        onClick={loadEarlier}
        size="sm"
        variant="ghost"
      >
        {isFetching
          ? t("workspaces.overview.activity.loading")
          : t("common.tryAgain")}
      </Button>
    );
  }

  return (
    <span aria-hidden="true" className="block h-px w-px" ref={sentinelRef} />
  );
};

/** The surface the days stand on, as the page's lists have it. */
const ACTIVITY_SURFACE_CLASS =
  "bg-background ring-border overflow-hidden rounded-xl shadow-xs/5 ring-1";

/** A row: when, then what happened. */
const ACTIVITY_ROW_CLASS = "grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 px-4";

const ACTIVITY_SKELETON_WIDTHS = ["w-24", "w-32", "w-28", "w-36"] as const;

const ActivityTimelineSkeleton = () => (
  <div aria-hidden="true" className={ACTIVITY_SURFACE_CLASS}>
    <div className="py-2">
      {ACTIVITY_SKELETON_WIDTHS.slice(0, 3).map((width) => (
        <div className={cn(ACTIVITY_ROW_CLASS, "min-h-14 py-2.5")} key={width}>
          <Skeleton className="mt-1 h-2 w-12" />
          <div>
            <Skeleton className="h-3 w-40" />
            <Skeleton className={cn("mt-3 h-3", width)} />
          </div>
        </div>
      ))}
    </div>
  </div>
);

const ActivityRunRow = ({
  group,
  onSelectGroup,
}: {
  group: ActivityGroup;
  onSelectGroup: (group: ActivityGroup) => void;
}) => {
  const t = useTranslations();
  const { items } = group;
  const first = items[0];
  if (group.type !== "automation_run") {
    return <ActivityItemRow group={group} onSelectGroup={onSelectGroup} />;
  }

  const showProvenance =
    resolveVisibleActivityTriggerType(first.trigger.type) !== null;
  const marker =
    first.performer.type === "agent" ? (
      <AiActionIcon className="size-3.5" />
    ) : (
      <WorkflowIcon className="size-3.5" />
    );

  return (
    <TimelineEntry activityAt={first.activityAt}>
      <div className="min-w-0 py-2.5">
        <div className="flex min-h-5 items-center gap-1.5 text-sm font-medium">
          <span className="text-muted-foreground">{marker}</span>
          <BidiText as="span">
            {first.performer.name ??
              t("workspaces.overview.activity.automatedService")}
          </BidiText>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground text-xs font-normal">
            <RunCount count={items.length} />
          </span>
        </div>
        {showProvenance && (
          <p className="text-muted-foreground mt-0.5 text-xs">
            <TriggerDetail item={first} />
          </p>
        )}
        <div className="mt-1 ps-5">
          {items.map((item) => (
            <RunActivityItem
              item={item}
              key={item.id}
              onSelectGroup={onSelectGroup}
            />
          ))}
        </div>
      </div>
    </TimelineEntry>
  );
};

const TimelineDateMarker = ({ activityAt }: { activityAt: string }) => {
  const format = useFormatter();
  const timestamp = Temporal.Instant.from(activityAt).epochMilliseconds;
  return (
    <time
      className="bg-muted/50 text-muted-foreground block border-y px-4 py-2 text-xs tabular-nums"
      dateTime={activityAt}
    >
      {format.dateTime(timestamp, { dateStyle: "long" })}
    </time>
  );
};

const TimelineEntry = ({
  activityAt,
  children,
}: {
  activityAt: string;
  children: ReactNode;
}) => {
  const format = useFormatter();
  const timestamp = Temporal.Instant.from(activityAt).epochMilliseconds;
  return (
    <div className={ACTIVITY_ROW_CLASS}>
      <Tooltip
        content={format.dateTime(timestamp, FULL_DATE_LONG_TIME_FORMAT)}
        render={
          <time
            className="text-muted-foreground pt-3 text-xs tabular-nums"
            dateTime={activityAt}
          >
            {format.dateTime(timestamp, { timeStyle: "short" })}
          </time>
        }
      />
      <div className="min-w-0">{children}</div>
    </div>
  );
};

const RunActivityItem = ({
  item,
  onSelectGroup,
}: {
  item: MatterActivityItem;
  onSelectGroup: (group: ActivityGroup) => void;
}) => (
  <Button
    className="-ms-2 block w-[calc(100%+0.5rem)]"
    onClick={() => onSelectGroup(toSingleActivityGroup(item))}
    variant="plain"
  >
    <span className="hover:bg-muted/40 flex min-h-11 w-full items-center rounded-md px-2">
      <ActivityTriplet group={toSingleActivityGroup(item)} />
    </span>
  </Button>
);

const RunCount = ({ count }: { count: number }) => {
  const t = useTranslations();
  return <span>{t("workspaces.overview.activity.runCount", { count })}</span>;
};

const ActivityItemRow = ({
  group,
  onSelectGroup,
}: {
  group: ActivityGroup;
  onSelectGroup: (group: ActivityGroup) => void;
}) => {
  const item = group.items[0];

  return (
    <TimelineEntry activityAt={item.activityAt}>
      <Button
        className="block w-full"
        onClick={() => onSelectGroup(group)}
        variant="plain"
      >
        <span className="hover:bg-muted/40 -mx-2 flex min-h-11 items-center rounded-md px-2 py-2">
          <ActivityTriplet detail="provenance" group={group} />
        </span>
      </Button>
    </TimelineEntry>
  );
};

export const ActivityDetailsSheet = ({
  group,
  onOpenChange,
  workspaceId,
}: {
  group: ActivityGroup | null;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
}) => {
  const format = useFormatter();
  const t = useTranslations();
  const navigate = useNavigate({ from: "/workspaces/$workspaceId" });
  if (!group) {
    return null;
  }

  const item = group.items[0];
  const showProvenance =
    resolveVisibleActivityTriggerType(item.trigger.type) !== null;
  // Every decision in a folded review sitting is about the same document, so
  // the group opens it the way a single row does.
  let openTarget: (() => void) | undefined;
  if (group.items.length === 1 || group.type === "review_decisions") {
    if (item.target.kind === "correspondence") {
      openTarget = () =>
        detached(
          navigate({
            to: "/workspaces/$workspaceId/correspondence/$correspondenceId",
            params: { workspaceId, correspondenceId: item.target.id },
          }),
          "activity.open-correspondence",
        );
    } else {
      openTarget = getOpenTarget(item, workspaceId);
    }
  }
  const rows = [
    {
      label: t("workspaces.overview.activity.details.dateTime"),
      value: (
        <time dateTime={item.activityAt}>
          {format.dateTime(
            Temporal.Instant.from(item.activityAt).epochMilliseconds,
            FULL_DATE_LONG_TIME_FORMAT,
          )}
        </time>
      ),
    },
    ...(group.type === "document_batch" && group.items.length > 1
      ? [
          {
            label: t("workspaces.overview.activity.filters.documents"),
            value: (
              <div className="space-y-1">
                {group.items.map((batchItem) => {
                  const batchOpenTarget = getOpenTarget(batchItem, workspaceId);
                  const content = (
                    <>
                      <span className="flex size-5 shrink-0 items-center justify-center">
                        {activityTargetIcon(batchItem)}
                      </span>
                      <span className="min-w-0">
                        <BidiText as="span" className="block wrap-break-word">
                          <TargetName item={batchItem} />
                          <TargetDeletedNote item={batchItem} />
                        </BidiText>
                        <span className="text-muted-foreground mt-0.5 block text-xs leading-4 tabular-nums">
                          <time dateTime={batchItem.activityAt}>
                            {format.dateTime(
                              Temporal.Instant.from(batchItem.activityAt)
                                .epochMilliseconds,
                              MEDIUM_DATE_SHORT_TIME_FORMAT,
                            )}
                          </time>
                        </span>
                      </span>
                    </>
                  );
                  if (!batchOpenTarget) {
                    return (
                      <div
                        className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-1.5 py-1"
                        key={batchItem.id}
                      >
                        {content}
                      </div>
                    );
                  }
                  return (
                    <Button
                      className="-ms-2 block w-[calc(100%+0.5rem)]"
                      key={batchItem.id}
                      onClick={() => {
                        onOpenChange(false);
                        batchOpenTarget();
                      }}
                      variant="plain"
                    >
                      <span className="hover:bg-muted grid min-h-11 w-full grid-cols-[1.25rem_minmax(0,1fr)] items-center gap-x-1.5 rounded-md px-2 py-1">
                        {content}
                      </span>
                    </Button>
                  );
                })}
              </div>
            ),
          },
        ]
      : []),
    ...(showProvenance
      ? [
          {
            label: t("workspaces.overview.activity.details.trigger"),
            value: <TriggerDetail item={item} />,
          },
        ]
      : []),
    ...(item.approval.status !== "not_required"
      ? [
          {
            label: t("workspaces.overview.activity.details.approval"),
            value: <ApprovalName status={item.approval.status} />,
          },
        ]
      : []),
    ...(item.approval.user
      ? [
          {
            label: t("workspaces.overview.activity.details.approvedBy"),
            value: <BidiText as="span">{item.approval.user.name}</BidiText>,
          },
        ]
      : []),
    ...(item.runId
      ? [
          {
            label: t("workspaces.overview.activity.details.runId"),
            value: <BidiText as="span">{item.runId}</BidiText>,
          },
        ]
      : []),
  ];

  return (
    <Sheet onOpenChange={onOpenChange} open>
      <SheetPopup
        side="inline-end"
        variant="inset"
        closeLabel={t("common.close")}
      >
        <SheetHeader>
          <SheetTitle>
            {t("workspaces.overview.activity.details.title")}
          </SheetTitle>
          <SheetDescription className="text-foreground pe-8">
            <ActivityTriplet group={group} />
          </SheetDescription>
        </SheetHeader>
        <SheetPanel>
          <DetailsGrid>
            {rows.map((row) => (
              <DetailsItem key={row.label} label={row.label}>
                {row.value}
              </DetailsItem>
            ))}
          </DetailsGrid>
        </SheetPanel>
        <SheetFooter>
          <DecisionBar
            footer
            cancel={
              <SheetClose render={<Button variant="outline" />}>
                {t("common.close")}
              </SheetClose>
            }
            main={
              openTarget && (
                <SheetClose
                  onClick={openTarget}
                  render={<Button variant="default" />}
                >
                  {t("workspaces.overview.activity.details.openTarget")}
                </SheetClose>
              )
            }
          />
        </SheetFooter>
      </SheetPopup>
    </Sheet>
  );
};

const SourceName = ({
  source,
}: {
  source: MatterActivityItem["trigger"]["source"];
}) => {
  const t = useTranslations();
  if (!source) {
    return t("workspaces.overview.activity.details.notAvailable");
  }
  switch (source) {
    case "chat":
      return t("navigation.chat");
    case "flow":
      return t("common.workflow");
    case "mcp":
      return t("workspaces.overview.activity.sources.mcp");
    default:
      return <BidiText as="span">{source}</BidiText>;
  }
};

const ApprovalName = ({
  status,
}: {
  status: MatterActivityItem["approval"]["status"];
}) => {
  const t = useTranslations();
  switch (status) {
    case "not_required":
      return t("workspaces.overview.activity.approvals.notRequired");
    case "pending":
      return t("workspaces.overview.activity.approvals.pending");
    case "approved":
      return t("workspaces.overview.activity.approvals.approved");
    case "rejected":
      return t("workspaces.overview.activity.approvals.rejected");
    default: {
      status satisfies never;
      return panic(`Unhandled status: ${String(status)}`);
    }
  }
};

type ActivityTripletProps = {
  detail?: "provenance";
  group: ActivityGroup;
};

/**
 * Actor, action and target share one two-column grid: a fixed leading column
 * holds the avatar and the target icon, so the actor's name, the action and
 * the target's name all start at the same inline offset.
 */
const ActivityTriplet = ({ detail, group }: ActivityTripletProps) => {
  const item = group.items[0];
  const showProvenance =
    detail === "provenance" &&
    resolveVisibleActivityTriggerType(item.trigger.type) !== null;
  return (
    <span className="flex min-w-0 flex-col gap-1 text-sm leading-5 wrap-anywhere">
      <span className="flex flex-wrap items-center gap-x-1.5">
        <ActivityAction group={group} />
        <span className="flex min-w-0 items-center gap-x-1.5 font-medium">
          <span className="flex size-4 shrink-0 items-center justify-center">
            {activityGroupTargetIcon(group)}
          </span>
          <BidiText as="span">
            <ActivityGroupTargetName group={group} />
          </BidiText>
        </span>
        {group.type !== "document_batch" && <TargetDeletedNote item={item} />}
      </span>
      <ActivityTargetThumbnail className="size-16" group={group} />
      <span className="text-muted-foreground flex flex-wrap items-center gap-x-1.5 text-xs">
        <PerformerCells item={item} />
        {showProvenance && <TriggerDetail item={item} />}
      </span>
    </span>
  );
};

/**
 * The performer as two cells of the triplet grid: the avatar (or automation
 * glyph) in the leading column and the name in the text column.
 */
const PerformerCells = ({ item }: { item: MatterActivityItem }) => {
  const t = useTranslations();
  if (item.performer.type === "user") {
    return (
      <PersonMentionLabel
        avatarClassName="size-4 text-[7px]"
        mention={{
          deletedAt: item.performer.deletedAt,
          image: item.performer.image,
          name:
            item.performer.name ??
            t("workspaces.overview.activity.deletedUser"),
        }}
      />
    );
  }
  return (
    <>
      <span className="flex size-4 items-center justify-center">
        {item.performer.type === "agent" ? (
          <AiActionIcon className="size-3.5" />
        ) : (
          <WorkflowIcon className="size-3.5" />
        )}
      </span>
      <BidiText as="span">
        {item.performer.name ??
          t("workspaces.overview.activity.automatedService")}
      </BidiText>
    </>
  );
};

/**
 * A preview of the image a single-file row is about. Rows about several files,
 * deleted files, or files without a generated thumbnail render nothing.
 */
const ActivityTargetThumbnail = ({
  className,
  group,
}: {
  className: string;
  group: ActivityGroup;
}) => {
  const workspaceId = use(ActivityWorkspaceContext);
  const item = group.items[0];
  const { target } = item;
  if (
    workspaceId === null ||
    (group.type === "document_batch" && group.items.length > 1) ||
    target.deleted ||
    !target.fieldId ||
    !target.hasThumbnail
  ) {
    return null;
  }
  return (
    <FileThumbnail
      alt={target.name ?? ""}
      className={className}
      fallbackIcon={activityTargetIcon(item)}
      fieldId={target.fieldId}
      hasThumbnail={target.hasThumbnail}
      placeholder={target.placeholder}
      workspaceId={workspaceId}
    />
  );
};

/**
 * The row's sentence about what happened. A document review states itself: the
 * run row names the document it started on, and a sitting of decisions states
 * how many findings it settled, so neither reads as a bare verb over an
 * unnamed automation.
 */
const ActivityAction = ({ group }: { group: ActivityGroup }) => {
  const t = useTranslations();
  const item = group.items[0];
  if (group.type === "review_decisions") {
    return t("workspaces.overview.activity.documentReview.decided", {
      count: group.items.length,
    });
  }
  if (item.target.kind === "documentReviewRun" && item.action === "execute") {
    return t("workspaces.overview.activity.documentReview.started");
  }
  if (item.target.kind === "translationRun" && item.action === "execute") {
    return t("workspaces.overview.activity.documentTranslation.started");
  }
  // The entry is about the link: the decision or statute itself stays.
  if (item.target.kind === "court" && item.action === "create") {
    return t(ROW_ACTION_LABEL_KEYS.add);
  }
  if (item.target.kind === "court" && item.action === "delete") {
    return t(ROW_ACTION_LABEL_KEYS.remove);
  }
  if (item.detail.type !== "none") {
    return <ActivityDetailAction detail={item.detail} />;
  }
  if (item.action !== "update") {
    return t(ROW_ACTION_LABEL_KEYS[item.action]);
  }
  const changedFields = [
    ...new Set(group.items.flatMap((activity) => activity.changedFields)),
  ];
  if (changedFields.length === 0) {
    return t(ROW_ACTION_LABEL_KEYS[item.action]);
  }
  return t("workspaces.overview.activity.updatedFields", {
    fields: changedFields
      .map((field) => t(CHANGED_FIELD_LABEL_KEYS[field]))
      .join(", "),
  });
};

const ActivityDetailAction = ({
  detail,
}: {
  detail: Exclude<MatterActivityItem["detail"], { type: "none" }>;
}) => {
  const t = useTranslations();
  switch (detail.type) {
    case "version": {
      const version = String(detail.versionNumber);
      return detail.change === "added"
        ? t("workspaces.overview.activity.versions.added", { version })
        : t("workspaces.overview.activity.versions.deleted", { version });
    }
    case "comment":
      return t(COMMENT_CHANGE_LABEL_KEYS[detail.change]);
    case "assignee": {
      if (detail.personName === null) {
        return detail.change === "added"
          ? t("workspaces.overview.activity.assignees.addedUnnamed")
          : t("workspaces.overview.activity.assignees.removedUnnamed");
      }
      const name = isolatedText(detail.personName);
      return detail.change === "added"
        ? t("workspaces.overview.activity.assignees.added", { name })
        : t("workspaces.overview.activity.assignees.removed", { name });
    }
    case "taskLink": {
      if (detail.linkedName === null) {
        return detail.change === "added"
          ? t("workspaces.overview.activity.taskLinks.addedUnnamed")
          : t("workspaces.overview.activity.taskLinks.removedUnnamed");
      }
      const name = isolatedText(detail.linkedName);
      return detail.change === "added"
        ? t("workspaces.overview.activity.taskLinks.added", { name })
        : t("workspaces.overview.activity.taskLinks.removed", { name });
    }
    default: {
      detail satisfies never;
      return panic("Unhandled activity detail");
    }
  }
};

const TargetName = ({ item }: { item: MatterActivityItem }) => {
  const t = useTranslations();
  return item.target.name || t(TARGET_LABEL_KEYS[item.target.kind]);
};

/** Says that the item is gone, unless the row is about its deletion. */
const TargetDeletedNote = ({ item }: { item: MatterActivityItem }) => {
  const t = useTranslations();
  if (!item.target.deleted || item.action === "delete") {
    return null;
  }
  return (
    <span className="text-muted-foreground font-normal">
      {t("workspaces.overview.activity.targetDeleted")}
    </span>
  );
};

const TriggerLabelWithSource = ({
  children,
  source,
}: {
  children: ReactNode;
  source: MatterActivityItem["trigger"]["source"];
}): ReactNode => {
  if (!source) {
    return children;
  }
  return (
    <>
      {children} · <SourceName source={source} />
    </>
  );
};

const TriggerDetail = ({ item }: { item: MatterActivityItem }) => {
  const t = useTranslations();
  const rawUser = item.trigger.user?.name;
  const user = rawUser ? isolatedText(rawUser) : null;
  const triggerType = resolveVisibleActivityTriggerType(item.trigger.type);
  if (!triggerType) {
    return null;
  }
  switch (triggerType) {
    case "user_dispatch": {
      if (!user) {
        return t("workspaces.overview.activity.provenance.dispatched");
      }
      if (item.trigger.source === "chat") {
        return t("workspaces.overview.activity.provenance.dispatchedInChatBy", {
          user,
        });
      }
      return t("workspaces.overview.activity.provenance.dispatchedBy", {
        user,
      });
    }
    case "schedule":
      return user
        ? t("workspaces.overview.activity.provenance.scheduledBy", { user })
        : t("workspaces.overview.activity.provenance.scheduled");
    case "credential":
      return user
        ? t("workspaces.overview.activity.provenance.connectedBy", { user })
        : t("workspaces.overview.activity.provenance.connected");
    case "agent_delegation":
      return user
        ? t("workspaces.overview.activity.provenance.delegatedBy", { user })
        : t("workspaces.overview.activity.provenance.delegated");
    case "webhook":
      return (
        <TriggerLabelWithSource source={item.trigger.source}>
          {t("workspaces.overview.activity.details.webhook")}
        </TriggerLabelWithSource>
      );
    case "system":
      return (
        <TriggerLabelWithSource source={item.trigger.source}>
          {t("workspaces.overview.activity.details.system")}
        </TriggerLabelWithSource>
      );
    default: {
      triggerType satisfies never;
      return panic(`Unhandled trigger type: ${String(triggerType)}`);
    }
  }
};

const targetIcon = (item: MatterActivityItem) => {
  const { kind } = item.target;
  switch (kind) {
    case "document":
    case "folder":
    case "task":
    case "message":
    case "link":
      return (
        <EntityKindIcon
          className="text-muted-foreground size-3.5"
          fileName={item.target.name}
          kind={kind}
          mimeType={item.target.mimeType}
        />
      );
    // A review row is about its document, so it wears the document's icon.
    case "documentReviewRun":
      return (
        <DocumentIcon
          className="size-3.5"
          fileName={item.target.name}
          mimeType={item.target.mimeType}
        />
      );
    case "translationRun":
      return <LanguagesIcon className="text-muted-foreground size-3.5" />;
    case "playbook":
      return <ListChecksIcon className="text-muted-foreground size-3.5" />;
    case "matter":
      return (
        <MatterIcon
          className="size-3.5"
          matter={{
            id: item.target.id,
            color: item.target.color,
            name: item.target.name ?? "",
          }}
        />
      );
    case "team":
      return <UsersIcon className="text-muted-foreground size-3.5" />;
    case "court":
      return <LandmarkIcon className="text-muted-foreground size-3.5" />;
    case "correspondence":
      return <MailIcon className="text-muted-foreground size-3.5" />;
    case "automation":
      return <WorkflowIcon className="text-muted-foreground size-3.5" />;
    default: {
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
    }
  }
};

const activityTargetIcon = (item: MatterActivityItem) => {
  if (
    item.target.kind === "document" &&
    (item.target.mimeType || item.target.name)
  ) {
    return (
      <DocumentIcon
        className="size-3.5"
        fileName={item.target.name}
        mimeType={item.target.mimeType}
      />
    );
  }
  return targetIcon(item);
};

const activityGroupTargetIcon = (group: ActivityGroup) => {
  if (group.type === "document_batch" && group.items.length > 1) {
    return (
      <span
        aria-hidden="true"
        className="flex w-5 items-center [&>*+*]:-ms-2.5"
      >
        {group.items.slice(0, 3).map((item) => (
          <span
            className="bg-background flex size-3.5 shrink-0 items-center justify-center rounded-xs"
            key={item.id}
          >
            {activityTargetIcon(item)}
          </span>
        ))}
      </span>
    );
  }
  return activityTargetIcon(group.items[0]);
};

const ActivityGroupTargetName = ({ group }: { group: ActivityGroup }) => {
  const t = useTranslations();
  if (group.type === "document_batch" && group.items.length > 1) {
    return t("workspaces.documentsCount", { count: group.items.length });
  }
  return <TargetName item={group.items[0]} />;
};

const getOpenTarget = (item: MatterActivityItem, workspaceId: string) => {
  const { target } = item;
  if (target.deleted || !target.entityId) {
    return undefined;
  }
  if (target.kind === "task") {
    return () =>
      useInspectorTabsStore.getState().openTask({
        label: target.name ?? "",
        taskId: target.entityId ?? target.id,
        workspaceId,
      });
  }
  if (
    (target.kind !== "document" &&
      target.kind !== "documentReviewRun" &&
      target.kind !== "translationRun") ||
    !target.fieldId ||
    !target.name ||
    !target.mimeType ||
    target.encrypted === null ||
    !isFileDisplayable({
      encrypted: target.encrypted,
      fileName: target.name,
      mimeType: target.mimeType,
      pdfFileId: target.pdfFileId,
    })
  ) {
    return undefined;
  }
  return () =>
    useInspectorTabsStore.getState().openFile({
      entityId: target.entityId ?? target.id,
      fileName: target.name ?? "",
      id: target.fieldId ?? "",
      label: target.name ?? "",
      mimeType: target.mimeType ?? undefined,
      pdfFileId: target.pdfFileId,
      propertyId: target.propertyId ?? undefined,
      workspaceId,
    });
};
