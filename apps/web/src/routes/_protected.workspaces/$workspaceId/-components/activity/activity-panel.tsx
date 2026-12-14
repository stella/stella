import {
  createContext,
  Suspense,
  use,
  useDeferredValue,
  useState,
} from "react";
import type { ReactElement, ReactNode } from "react";

import {
  useInfiniteQuery,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useDebouncedCallback } from "use-debounce";
import { useTranslations } from "use-intl";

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
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useLatestCallback } from "@stll/ui/effects";
import {
  AiActionIcon,
  ChevronDownIcon,
  Clock3Icon,
  DownloadIcon,
  LandmarkIcon,
  LanguagesIcon,
  ListChecksIcon,
  ListFilterIcon,
  ListIcon,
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
  fadeScrollEdges,
  SCROLL_EDGE_FADE_CLASS,
} from "@stll/ui/scroll-edge-fade";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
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
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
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
  expandActivityGroupsForList,
  groupActivityItems,
  resolveSelectedActivityGroup,
  resolveVisibleActivityTriggerType,
  ROW_ACTION_LABEL_KEYS,
  TARGET_LABEL_KEYS,
  toMatterActivityDatePickerValues,
  toMatterActivityDateRange,
  toSingleActivityGroup,
} from "./activity-panel.logic";
import { HorizontalTodayMarker } from "./activity-today-marker";

type ActivityPanelProps = { workspaceId: string };

/** The matter whose activity is shown; file thumbnails are served per matter. */
export const ActivityWorkspaceContext = createContext<string | null>(null);

type ActivityDay = [ActivityGroup, ...ActivityGroup[]];
type ActivityViewMode = "timeline" | "list";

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

const FIRST_STRONG_ISOLATE = String.fromCodePoint(8296);
const POP_DIRECTIONAL_ISOLATE = String.fromCodePoint(8297);
const isolateBidi = (value: string): string =>
  `${FIRST_STRONG_ISOLATE}${value}${POP_DIRECTIONAL_ISOLATE}`;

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

const useActivityQuery = (
  workspaceId: string,
  filters: MatterActivityFilters,
) => {
  const user = useAuthenticatedUser();
  return useSuspenseInfiniteQuery(
    overviewActivityOptions({
      viewer: { userId: user.id, organizationId: user.activeOrganizationId },
      filters,
      workspaceId,
    }),
  );
};

const advancedFilterCount = (filters: MatterActivityFilters) =>
  [
    filters.action !== "all",
    filters.actorId !== null,
    filters.from !== null,
    filters.toExclusive !== null,
  ].filter(Boolean).length;

const ActivityHeading = () => {
  const t = useTranslations();
  return (
    <h2
      className="text-muted-foreground text-sm font-medium"
      id="matter-activity-heading"
    >
      {t("workspaces.overview.activity.title")}
    </h2>
  );
};

export const ActivityPanel = ({ workspaceId }: ActivityPanelProps) => (
  <section aria-labelledby="matter-activity-heading">
    <Suspense
      fallback={
        <>
          <div className="mb-3">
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
  const [viewMode, setViewMode] = useState<ActivityViewMode>("timeline");
  const deferredFilters = useDeferredValue(filters);
  const { from: fromDate, to: toDate } =
    toMatterActivityDatePickerValues(filters);
  const isFilterPending = filters !== deferredFilters;
  const query = useActivityQuery(workspaceId, deferredFilters);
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
        <ActivityHeading />
        <p className="text-muted-foreground mt-2 text-sm">
          {t("workspaces.overview.activity.empty")}
        </p>
      </>
    );
  }
  const viewOptions = [
    {
      icon: Clock3Icon,
      label: t("workspaces.overview.activity.views.timeline"),
      value: "timeline",
    },
    {
      icon: ListIcon,
      label: t("workspaces.overview.activity.views.list"),
      value: "list",
    },
  ] as const;

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <ActivityHeading />
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <SegmentedIconToggle
            onChange={setViewMode}
            options={viewOptions}
            size="touch"
            value={viewMode}
          />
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
              <ListFilterIcon className="size-3.5" />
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

      <div
        aria-busy={isFilterPending}
        className={cn(
          isFilterPending
            ? "opacity-60 transition-opacity duration-150"
            : "opacity-100 transition-opacity duration-150",
        )}
      >
        <ActivityTimeline
          query={query}
          onSelectedGroupChange={setSelectedGroupId}
          selectedGroupId={selectedGroupId}
          viewMode={viewMode}
          workspaceId={workspaceId}
        />
      </div>
    </>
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
  const [open, setOpen] = useState(false);
  const [actorSearch, setActorSearch] = useState("");
  const [selectedActorDetails, setSelectedActorDetails] =
    useState<MatterActivityActor | null>(null);
  const debouncedSetActorSearch = useDebouncedCallback(setActorSearch, 300);
  const actorsQuery = useInfiniteQuery({
    ...overviewActivityActorsOptions(workspaceId, actorSearch),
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

    const data = result.value;
    const blob =
      data instanceof Response
        ? await data.blob()
        : new Blob(
            [
              format === "json" && typeof data !== "string"
                ? JSON.stringify(data)
                : String(data),
            ],
            {
              type:
                format === "csv"
                  ? "text/csv; charset=utf-8"
                  : "application/json; charset=utf-8",
            },
          );
    downloadFile(blob, `matter-activity.${format}`);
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
  query,
  onSelectedGroupChange,
  selectedGroupId,
  viewMode,
  workspaceId,
}: {
  query: ReturnType<typeof useActivityQuery>;
  onSelectedGroupChange: (groupId: string | null) => void;
  selectedGroupId: string | null;
  viewMode: ActivityViewMode;
  workspaceId: string;
}) => {
  const t = useTranslations();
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
  } else if (viewMode === "list") {
    activityContent = (
      <>
        <ActivityList groups={groups} onSelectGroup={onSelectGroup} />
        {query.hasNextPage && (
          <ActivityLoadSentinel
            hasError={query.isFetchNextPageError}
            isFetching={query.isFetchingNextPage}
            onLoadEarlier={loadEarlier}
          />
        )}
      </>
    );
  } else {
    activityContent = (
      <>
        <HorizontalTimeline
          days={days}
          hasNextPage={query.hasNextPage}
          hasNextPageError={query.isFetchNextPageError}
          isFetchingNextPage={query.isFetchingNextPage}
          onLoadEarlier={loadEarlier}
          onSelectGroup={onSelectGroup}
        />
        <div className="md:hidden">
          {days.map((dayGroups) => (
            <div key={activityDayKey(dayGroups[0].items[0].activityAt)}>
              <TimelineDateMarker
                activityAt={dayGroups[0].items[0].activityAt}
              />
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
      </>
    );
  }

  return (
    <ActivityWorkspaceContext value={workspaceId}>
      <div className="bg-background ring-foreground/5 overflow-hidden rounded-xl shadow-sm ring-1">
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
  horizontal?: boolean;
  isFetching: boolean;
  onLoadEarlier: () => void;
};

type ObserveActivityIntersectionOptions = {
  node: HTMLSpanElement;
  onIntersect: () => void;
  root: Element | null;
};

const observeActivityIntersection = ({
  node,
  onIntersect,
  root,
}: ObserveActivityIntersectionOptions) => {
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.at(-1)?.isIntersecting) {
        return;
      }
      observer.disconnect();
      onIntersect();
    },
    { root },
  );
  observer.observe(node);
  return () => observer.disconnect();
};

const ActivityLoadSentinel = ({
  hasError,
  horizontal = false,
  isFetching,
  onLoadEarlier,
}: ActivityLoadSentinelProps) => {
  const t = useTranslations();
  const loadEarlier = useLatestCallback(onLoadEarlier);
  const sentinelRef = (node: HTMLSpanElement | null) => {
    if (!node || hasError || isFetching) {
      return undefined;
    }
    const root = horizontal ? node.closest("[data-activity-scroll]") : null;
    if (horizontal && !root) {
      return undefined;
    }
    return observeActivityIntersection({
      node,
      onIntersect: loadEarlier,
      root,
    });
  };

  if (hasError) {
    return (
      <Button
        className={cn(
          horizontal ? "mx-4 min-h-11 shrink-0 self-end" : "m-2 min-h-11",
        )}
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
    <span
      aria-hidden="true"
      className={cn(horizontal ? "h-px w-px shrink-0" : "block h-px w-px")}
      ref={sentinelRef}
    />
  );
};

const ACTIVITY_SKELETON_WIDTHS = ["w-24", "w-32", "w-28", "w-36"] as const;

const revealCurrentActivity = (node: HTMLSpanElement | null) => {
  if (!node) {
    return;
  }
  const scrollArea = node.closest<HTMLElement>("[data-activity-scroll]");
  if (!scrollArea) {
    return;
  }
  const prefersReducedMotion = globalThis.matchMedia(
    "(prefers-reduced-motion: reduce)",
  ).matches;
  const behavior =
    scrollArea.dataset["activityPositioned"] && !prefersReducedMotion
      ? "smooth"
      : "instant";
  scrollArea.dataset["activityPositioned"] = "true";
  node.scrollIntoView({ behavior, block: "nearest", inline: "end" });
};

const ActivityTimelineSkeleton = () => (
  <div
    aria-hidden="true"
    className="bg-background ring-foreground/5 overflow-hidden rounded-xl shadow-sm ring-1"
  >
    <div className="hidden overflow-hidden md:block">
      <div className="flex min-w-max px-5 pt-4 pb-5">
        {ACTIVITY_SKELETON_WIDTHS.map((width, index) => (
          <div className="w-64 shrink-0" key={width}>
            {index === 0 ? (
              <Skeleton className="h-3 w-24" />
            ) : (
              <div className="h-3" />
            )}
            <Skeleton className="mt-2 h-2 w-12" />
            <div className="relative mt-3 h-3">
              <span className="bg-border absolute start-0 end-0 top-1/2 h-px" />
              <span className="bg-foreground-disabled absolute start-0 top-0 h-3 w-px" />
            </div>
            <div className="mt-3 pe-8">
              <Skeleton className={cn("h-3", width)} />
              <Skeleton className="mt-3 h-3 w-40" />
            </div>
          </div>
        ))}
      </div>
    </div>
    <div className="py-2 md:hidden">
      {ACTIVITY_SKELETON_WIDTHS.slice(0, 3).map((width) => (
        <div
          className="grid min-h-16 grid-cols-[5.5rem_1.5rem_minmax(0,1fr)]"
          key={width}
        >
          <Skeleton className="ms-auto me-1 mt-3 h-2 w-12" />
          <span className="relative flex justify-center">
            <span className="bg-border absolute inset-y-0 start-1/2 w-px" />
          </span>
          <div className="py-3 ps-3 pe-4">
            <Skeleton className={cn("h-3", width)} />
            <Skeleton className="mt-3 h-3 w-40" />
          </div>
        </div>
      ))}
    </div>
  </div>
);

const HorizontalTimeline = ({
  days,
  hasNextPageError,
  hasNextPage,
  isFetchingNextPage,
  onLoadEarlier,
  onSelectGroup,
}: {
  days: ActivityDay[];
  hasNextPageError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadEarlier: () => void;
  onSelectGroup: (group: ActivityGroup) => void;
}) => (
  <div
    className={cn(
      "hidden overflow-x-auto overscroll-x-contain [--fade-size:2.5rem] md:block",
      SCROLL_EDGE_FADE_CLASS,
    )}
    data-activity-scroll=""
    ref={fadeScrollEdges}
  >
    <div className="flex min-w-max snap-x snap-proximity flex-row-reverse px-5 pt-4 pb-5">
      <HorizontalTodayMarker />
      <span
        aria-hidden="true"
        className="size-px shrink-0"
        key={days.at(0)?.at(0)?.id}
        ref={revealCurrentActivity}
      />
      {days.flatMap((dayGroups) =>
        dayGroups.map((group, index) => (
          <HorizontalActivityMilestone
            dateAt={
              index === dayGroups.length - 1
                ? group.items[0].activityAt
                : undefined
            }
            group={group}
            key={group.id}
            onSelectGroup={onSelectGroup}
          />
        )),
      )}
      {hasNextPage && (
        <ActivityLoadSentinel
          hasError={hasNextPageError}
          horizontal
          isFetching={isFetchingNextPage}
          onLoadEarlier={onLoadEarlier}
        />
      )}
    </div>
  </div>
);

const HorizontalActivityMilestone = ({
  dateAt,
  group,
  onSelectGroup,
}: {
  dateAt: string | undefined;
  group: ActivityGroup;
  onSelectGroup: (group: ActivityGroup) => void;
}) => {
  const t = useTranslations();
  const { items } = group;
  const first = items[0];

  if (group.type !== "automation_run") {
    return (
      <HorizontalMilestoneFrame activityAt={first.activityAt} dateAt={dateAt}>
        <Button
          className="-ms-2 block w-[calc(100%+0.5rem)]"
          onClick={() => onSelectGroup(group)}
          variant="plain"
        >
          <span className="hover:bg-muted/40 flex min-h-11 w-full items-start rounded-md px-2 py-1">
            <ActivityTriplet detail="provenance" group={group} size="compact" />
          </span>
        </Button>
      </HorizontalMilestoneFrame>
    );
  }

  const marker =
    first.performer.type === "agent" ? (
      <AiActionIcon className="size-4" />
    ) : (
      <WorkflowIcon className="size-4" />
    );
  const showProvenance =
    resolveVisibleActivityTriggerType(first.trigger.type) !== null;
  return (
    <HorizontalMilestoneFrame activityAt={first.activityAt} dateAt={dateAt}>
      <div className="flex min-h-5 items-center gap-1.5 text-[13px] leading-5 font-medium">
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
        <p className="text-muted-foreground text-2xs mt-0.5 leading-4">
          <TriggerDetail item={first} />
        </p>
      )}
      <div className="mt-3 space-y-1">
        {items.map((item) => (
          <HorizontalRunActivityItem
            item={item}
            key={item.id}
            onSelectGroup={onSelectGroup}
          />
        ))}
      </div>
    </HorizontalMilestoneFrame>
  );
};

const HorizontalMilestoneFrame = ({
  activityAt,
  children,
  dateAt,
}: {
  activityAt: string;
  children: ReactNode;
  dateAt: string | undefined;
}) => {
  const format = useFormatter();
  const timestamp = Temporal.Instant.from(activityAt).epochMilliseconds;
  return (
    <article className="animate-in fade-in-0 slide-in-from-right-1 rtl:slide-in-from-left-1 w-64 shrink-0 snap-start duration-300 motion-reduce:animate-none">
      <div className="text-muted-foreground h-5 pe-8 text-[13px] font-medium tabular-nums">
        {dateAt
          ? format.dateTime(Temporal.Instant.from(dateAt).epochMilliseconds, {
              dateStyle: "long",
            })
          : null}
      </div>
      <Tooltip
        content={format.dateTime(timestamp, FULL_DATE_LONG_TIME_FORMAT)}
        render={
          <time
            className="text-muted-foreground text-2xs mt-1 block h-4 pe-8 tabular-nums"
            dateTime={activityAt}
          >
            {format.dateTime(timestamp, { timeStyle: "short" })}
          </time>
        }
      />
      <div aria-hidden="true" className="relative mt-2 h-3">
        <span className="bg-border absolute start-0 end-0 top-1/2 h-px" />
        <span className="bg-muted-foreground absolute start-0 top-0 h-3 w-px" />
      </div>
      <div className="mt-3 min-w-0 pe-8">{children}</div>
    </article>
  );
};

const HorizontalRunActivityItem = ({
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
      <ActivityTriplet group={toSingleActivityGroup(item)} size="compact" />
    </span>
  </Button>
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
    <TimelineEntry activityAt={first.activityAt} marker={marker}>
      <div className="min-w-0 py-2.5 ps-3 pe-4">
        <div className="flex min-h-6 items-center gap-1.5 text-sm font-medium">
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
        <div className="mt-2.5 space-y-0.5 ps-3">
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
    <div className="grid min-h-11 grid-cols-[5.5rem_1.5rem_minmax(0,1fr)]">
      <span aria-hidden="true" />
      <span className="relative flex items-center justify-center">
        <span
          aria-hidden="true"
          className="bg-border absolute inset-y-0 start-1/2 w-px"
        />
        <span
          aria-hidden="true"
          className="bg-muted-foreground relative z-10 h-px w-3"
        />
      </span>
      <time
        className="text-muted-foreground flex items-center ps-3 pe-4 text-xs font-medium tabular-nums"
        dateTime={activityAt}
      >
        {format.dateTime(timestamp, { dateStyle: "long" })}
      </time>
    </div>
  );
};

const TimelineEntry = ({
  activityAt,
  children,
  marker,
}: {
  activityAt: string;
  children: ReactNode;
  marker: ReactElement;
}) => {
  const format = useFormatter();
  const timestamp = Temporal.Instant.from(activityAt).epochMilliseconds;
  return (
    <div className="group grid grid-cols-[5.5rem_1.5rem_minmax(0,1fr)]">
      <Tooltip
        content={format.dateTime(timestamp, FULL_DATE_LONG_TIME_FORMAT)}
        render={
          <time
            className="text-muted-foreground text-2xs flex items-start justify-end pe-1 pt-3 tabular-nums"
            dateTime={activityAt}
          >
            {format.dateTime(timestamp, { timeStyle: "short" })}
          </time>
        }
      />
      <span className="relative flex justify-center">
        <span
          aria-hidden="true"
          className="bg-border timeline-marker-cutout absolute inset-y-0 start-1/2 w-px"
        />
        <span className="text-muted-foreground group-hover:text-foreground mt-2.5 flex size-7 items-center justify-center rounded-full">
          {marker}
        </span>
      </span>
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
      <ActivityTriplet group={toSingleActivityGroup(item)} size="default" />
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
  const icon = activityGroupTargetIcon(group);

  return (
    <TimelineEntry activityAt={item.activityAt} marker={icon}>
      <Button
        className="block w-full"
        onClick={() => onSelectGroup(group)}
        variant="plain"
      >
        <span className="hover:bg-muted/40 flex min-h-11 w-full items-center rounded-md py-2 ps-3 pe-4">
          <ActivityTriplet detail="provenance" group={group} size="default" />
        </span>
      </Button>
    </TimelineEntry>
  );
};

const ActivityList = ({
  groups,
  onSelectGroup,
}: {
  groups: ActivityGroup[];
  onSelectGroup: (group: ActivityGroup) => void;
}) => {
  const format = useFormatter();
  const t = useTranslations();
  const listGroups = expandActivityGroupsForList(groups);
  return (
    <div className="overflow-x-auto">
      <Table inset="card" scroll="parent">
        <TableCaption className="sr-only">
          {t("workspaces.overview.activity.title")}
        </TableCaption>
        <TableHeader className="sr-only md:not-sr-only">
          <TableRow>
            <TableHead className="w-40" scope="col">
              {t("workspaces.overview.activity.list.dateTime")}
            </TableHead>
            <TableHead className="w-48" scope="col">
              {t("workspaces.overview.activity.list.actor")}
            </TableHead>
            <TableHead scope="col">
              {t("common.itemTypeValues.event")}
            </TableHead>
            <TableHead className="w-56" scope="col">
              {t("workspaces.overview.activity.list.provenance")}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="block md:table-row-group">
          {listGroups.map((group) => {
            const item = group.items[0];
            const showProvenance =
              resolveVisibleActivityTriggerType(item.trigger.type) !== null;
            return (
              <TableRow
                className="group grid grid-cols-2 md:table-row"
                key={group.id}
              >
                {/* Below md the row is a two-column card: the date and the
                    performer open it and the provenance closes it, so their
                    padding differs by breakpoint and lives inside the cell. */}
                <TableCell className="md:table-cell" flush>
                  <div className="px-4 pt-3 md:py-2.5">
                    <time
                      className="text-muted-foreground text-xs tabular-nums"
                      dateTime={item.activityAt}
                    >
                      {format.dateTime(
                        Temporal.Instant.from(item.activityAt)
                          .epochMilliseconds,
                        MEDIUM_DATE_SHORT_TIME_FORMAT,
                      )}
                    </time>
                  </div>
                </TableCell>
                <TableCell
                  className="min-w-0 text-end whitespace-normal md:table-cell md:text-start"
                  flush
                >
                  <div className="px-4 pt-3 md:py-2.5">
                    <Performer item={item} />
                  </div>
                </TableCell>
                <TableCell
                  className="col-span-2 min-w-0 whitespace-normal md:table-cell"
                  flush
                >
                  <Button
                    className="block w-full"
                    focusRing="inside"
                    onClick={() => onSelectGroup(group)}
                    variant="plain"
                  >
                    <span className="hover:bg-muted/40 in-focus-visible:bg-muted/40 block min-h-14 w-full px-4 py-2.5 text-sm leading-5">
                      <span className="block">
                        <ActivityAction group={group} />
                      </span>
                      <span className="mt-1 grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-x-1.5 font-medium">
                        <span className="flex size-5 items-center justify-center">
                          {activityGroupTargetIcon(group)}
                        </span>
                        <BidiText as="span">
                          <ActivityGroupTargetName group={group} />
                        </BidiText>
                        <ActivityTargetThumbnail
                          className="col-start-2 mt-1.5 size-10"
                          group={group}
                        />
                      </span>
                    </span>
                  </Button>
                </TableCell>
                <TableCell
                  className="col-span-2 min-w-0 whitespace-normal md:table-cell"
                  flush
                  tone="muted"
                >
                  <div className="px-4 pb-3 text-xs leading-4 md:py-2.5">
                    {showProvenance ? <TriggerDetail item={item} /> : null}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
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
            <ActivityTriplet group={group} size="default" />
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
          <SheetClose render={<Button variant="ghost" />}>
            {t("common.close")}
          </SheetClose>
          {openTarget && (
            <SheetClose
              onClick={openTarget}
              render={<Button variant="default" />}
            >
              {t("workspaces.overview.activity.details.openTarget")}
            </SheetClose>
          )}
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
      return t("workspaces.overview.activity.sources.chat");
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

const Performer = ({ item }: { item: MatterActivityItem }) => {
  const t = useTranslations();
  if (item.performer.type === "user") {
    return (
      <BidiText as="span" className="inline-flex">
        <PersonMentionLabel
          avatarClassName="size-5 text-[8px]"
          className="inline-flex"
          mention={{
            deletedAt: item.performer.deletedAt,
            image: item.performer.image,
            name:
              item.performer.name ??
              t("workspaces.overview.activity.deletedUser"),
          }}
        />
      </BidiText>
    );
  }
  return (
    <BidiText
      as="span"
      className="inline-flex items-center gap-1.5 font-medium"
    >
      <span className="flex size-5 items-center justify-center">
        {item.performer.type === "agent" ? (
          <AiActionIcon className="size-3.5" />
        ) : (
          <WorkflowIcon className="size-3.5" />
        )}
      </span>
      {item.performer.name ??
        t("workspaces.overview.activity.automatedService")}
    </BidiText>
  );
};

type ActivityTripletProps = {
  detail?: "provenance";
  group: ActivityGroup;
  size: "compact" | "default";
};

/**
 * Actor, action and target share one two-column grid: a fixed leading column
 * holds the avatar and the target icon, so the actor's name, the action and
 * the target's name all start at the same inline offset.
 */
const ActivityTriplet = ({ detail, group, size }: ActivityTripletProps) => {
  const item = group.items[0];
  const compact = size === "compact";
  const showProvenance =
    detail === "provenance" &&
    resolveVisibleActivityTriggerType(item.trigger.type) !== null;
  return (
    <span
      className={cn(
        "grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-x-1.5 wrap-anywhere",
        compact ? "text-[13px] leading-5" : "text-sm leading-5",
      )}
    >
      <PerformerCells item={item} />
      <span className="col-start-2 mt-1">
        <ActivityAction group={group} />
      </span>
      <span className="mt-1 flex size-5 items-center justify-center">
        {activityGroupTargetIcon(group)}
      </span>
      <BidiText as="span" className="mt-1 font-medium">
        <ActivityGroupTargetName group={group} />
      </BidiText>
      <ActivityTargetThumbnail
        className="col-start-2 mt-2 size-16"
        group={group}
      />
      {showProvenance && (
        <span
          className={cn(
            "text-muted-foreground col-start-2 mt-0.5",
            compact ? "text-2xs leading-4" : "text-xs leading-4",
          )}
        >
          <TriggerDetail item={item} />
        </span>
      )}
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
        avatarClassName="size-5 text-2xs"
        className="contents"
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
      <span className="flex size-5 items-center justify-center">
        {item.performer.type === "agent" ? (
          <AiActionIcon className="size-3.5" />
        ) : (
          <WorkflowIcon className="size-3.5" />
        )}
      </span>
      <BidiText as="span" className="min-h-5 font-medium">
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
  if (detail.type === "version") {
    const version = String(detail.versionNumber);
    return detail.change === "added"
      ? t("workspaces.overview.activity.versions.added", { version })
      : t("workspaces.overview.activity.versions.deleted", { version });
  }
  const name = detail.linkedName;
  if (name === null) {
    return detail.change === "added"
      ? t("workspaces.overview.activity.taskLinks.addedUnnamed")
      : t("workspaces.overview.activity.taskLinks.removedUnnamed");
  }
  return detail.change === "added"
    ? t("workspaces.overview.activity.taskLinks.added", {
        name: isolateBidi(name),
      })
    : t("workspaces.overview.activity.taskLinks.removed", {
        name: isolateBidi(name),
      });
};

const TargetName = ({ item }: { item: MatterActivityItem }) => {
  const t = useTranslations();
  return item.target.name || t(TARGET_LABEL_KEYS[item.target.kind]);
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
  const user = rawUser ? isolateBidi(rawUser) : null;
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
    (target.kind !== "document" && target.kind !== "documentReviewRun") ||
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
