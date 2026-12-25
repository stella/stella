import type * as React from "react";
import { useMemo, useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { maxOf } from "@stll/collections";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { EntityActions } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import { Heading, HEADING_VARIANT_CLASS_NAMES } from "@stll/ui/heading";
import { PlusIcon, SquareCheckIcon, UploadIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { UNKNOWN_AUTHOR_LABEL } from "@stll/ui/review-author-avatar";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { isTerminalFlowRunStatus } from "@/components/flows/flow-meta";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { OverviewFact, OverviewFacts } from "@/components/overview-facts";
import { PersonMentionLabel } from "@/components/person-mention-label";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { UserIdentity, UserIdentityAvatar } from "@/components/user-avatar";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { getWeekStart, toISODate } from "@/components/workspaces/entity-utils";
import { isTaskStatus } from "@/components/workspaces/tasks/task-detail-constants";
import { useTaskStatusAction } from "@/components/workspaces/tasks/task-status-menu";
import { SharepointFirstUseImportAction } from "@/features/sharepoint/sharepoint-first-use-import";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { useWorkflowsPreviewEnabled } from "@/hooks/use-workflows-preview";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { getFormatter } from "@/i18n/i18n-store";
import { getFirstWeekday } from "@/i18n/week";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { getDisplayName } from "@/lib/get-display-name";
import { useIsPastOrganizationDay } from "@/lib/organization/organization-today";
import { queryView } from "@/lib/query-view.logic";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import {
  DAY_AND_MONTH_FORMAT,
  WEEKDAY_INITIAL_FORMAT,
} from "@/lib/relative-time";
import { useCreateTask } from "@/lib/workspaces/mutations/tasks";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";
import { overviewOptions } from "@/lib/workspaces/queries";
import { flowRunsOptions } from "@/lib/workspaces/queries/flow-runs";
import {
  timeEntrySummaryOptions,
  timeEntryTeamSummaryOptions,
} from "@/lib/workspaces/queries/time-entries";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { ActivityPanel } from "@/routes/_protected.workspaces/$workspaceId/-components/activity/activity-panel";
import { OVERVIEW_VIEW_CLASS } from "@/routes/_protected.workspaces/$workspaceId/-components/overview-view.pending";

import {
  isTeamWeekEmpty,
  OverviewTimeRead,
  OverviewTimeTrend,
} from "./overview-time-read";

type OverviewViewProps = {
  workspaceId: string;
};

const MAX_VISIBLE_TEAM_AVATARS = 4;
const OVERVIEW_PANEL_CLASS = "bg-background overflow-hidden rounded-lg border";
const TEAM_HEATMAP_GRID_CLASS =
  "grid grid-cols-[minmax(3.5rem,1fr)_repeat(7,1.375rem)_2.5rem] items-center gap-x-1";

// ── Helpers ───────────────────────────────────────────────

const getLocaleDayLabel = (dayIndex: number, firstWeekday: number) => {
  const date = Temporal.PlainDate.from("2026-01-04").add({
    days: firstWeekday + dayIndex,
  });
  return getFormatter()
    .dateTime(
      date.toZonedDateTime({
        plainTime: Temporal.PlainTime.from("00:00"),
        timeZone: "UTC",
      }).epochMilliseconds,
      { ...WEEKDAY_INITIAL_FORMAT, timeZone: "UTC" },
    )
    .toUpperCase();
};

const toDateTimeEpoch = (value: string): number => {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return Temporal.PlainDate.from(value).toZonedDateTime({
      plainTime: Temporal.PlainTime.from("00:00"),
      timeZone: "UTC",
    }).epochMilliseconds;
  }
  return Temporal.Instant.from(value).epochMilliseconds;
};

// Round to one decimal and render the locale's translated `hour` unit, so the
// suffix follows the active language rather than a hardcoded English "h".
const formatHours = (hours: number) =>
  getFormatter().number(Math.round(hours * 10) / 10, {
    style: "unit",
    unit: "hour",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  });

// ── Main component ───────────────────────────────────────

export const OverviewView = ({ workspaceId }: OverviewViewProps) => {
  const t = useTranslations();
  const workflowsEnabled = useWorkflowsPreviewEnabled();
  const canReadTimeEntries = usePermissions({ timeEntry: ["read"] });
  const canReviewTimeEntries = usePermissions({ timeEntry: ["approve"] });
  const timeBillingEnabled = useTimeBillingRouteEnabled() && canReadTimeEntries;
  const tWorkspaces = useTranslations("workspaces");
  const locale = useFormattingLocale();
  const firstWeekday = getFirstWeekday(locale);
  const navigate = useNavigate({ from: "/workspaces/$workspaceId" });
  const user = useAuthenticatedUser();
  const userId = user.id;
  const { data } = useSuspenseQuery(
    overviewOptions({ workspaceId, organizationId: user.activeOrganizationId }),
  );
  const [, handleCreateFileEntities] = useCreateFileEntities(workspaceId);
  const openUploadPicker = () =>
    openFilePicker({
      multiple: true,
      onPick: (files) => {
        handleCreateFileEntities({ files, parentId: null });
      },
    });
  // Views — find view IDs by layout type for stat card navigation
  const viewsQuery = useQuery(viewsOptions(workspaceId));
  const viewsView = queryView(viewsQuery);
  const views = viewsView.type === "items" ? viewsView.items : undefined;
  // The Workflows tab owns the runs fetch; this matter-overview entry point only
  // reads that cache (`enabled: false`) so the general matter shell never fires
  // GET /flows/runs for a feature most matters never open. The count reflects
  // active runs once the Workflows surface has populated the cache, and stays 0
  // (never a loading variant) until then.
  const flowRunsDataQuery = useQuery({
    ...flowRunsOptions({ workspaceId }),
    enabled: false,
  });
  const flowRunsDataView = queryView(flowRunsDataQuery);
  const flowRunsData =
    flowRunsDataView.type === "items" ? flowRunsDataView.items : undefined;
  const activeFlowRunCount =
    flowRunsData && "items" in flowRunsData
      ? flowRunsData.items.filter((run) => !isTerminalFlowRunStatus(run.status))
          .length
      : 0;
  const findViewByType = (type: string) =>
    views?.find((v) => v.layout.type === type);
  const viewLink = (view: { id: string } | undefined) =>
    view === undefined
      ? undefined
      : ({
          to: "/workspaces/$workspaceId/$viewId",
          params: { workspaceId, viewId: view.id },
        } as const);

  const createTask = useCreateTask();
  const createTaskOnce = useSingleFlight();
  const handleCreateTask = async () =>
    createTaskOnce.runSettled((onSettled) => {
      createTask.mutate(workspaceId, { onSettled });
    });

  const taskStatusAction = useTaskStatusAction(workspaceId);

  const hasDocuments = data.documentCount > 0;

  // Re-compute the current date when the user returns to the
  // tab so the heatmap refreshes across day/week boundaries.
  const [today, setToday] = useState(() =>
    Temporal.Now.instant()
      .toZonedDateTimeISO(Temporal.Now.timeZoneId())
      .toPlainDate()
      .toString(),
  );
  useMountEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        setToday(
          Temporal.Now.instant()
            .toZonedDateTimeISO(Temporal.Now.timeZoneId())
            .toPlainDate()
            .toString(),
        );
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });

  const tasks = data.upcomingAgenda;
  const isPast = useIsPastOrganizationDay();

  // Anchor the calculation to the tracked local date so visibility-driven day
  // rollover updates are explicit dependencies rather than cache invalidators.
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const weekStart = useMemo(
    () => getWeekStart(locale, Temporal.PlainDate.from(today)),
    [today, locale],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const weekEnd = useMemo(() => weekStart.add({ days: 6 }), [weekStart]);

  const timeSummaryView = queryView(
    useQuery({
      ...timeEntrySummaryOptions(
        workspaceId,
        userId,
        toISODate(weekStart),
        toISODate(weekEnd),
      ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      enabled: timeBillingEnabled && !canReviewTimeEntries,
    }),
  );

  const teamTimeSummaryView = queryView(
    useQuery({
      ...timeEntryTeamSummaryOptions(
        workspaceId,
        userId,
        toISODate(weekStart),
        toISODate(weekEnd),
      ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      enabled: timeBillingEnabled && canReviewTimeEntries,
    }),
  );

  // Previous week for trend comparison
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const prevWeekStart = useMemo(
    () => weekStart.subtract({ days: 7 }),
    [weekStart],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const prevWeekEnd = useMemo(
    () => weekStart.subtract({ days: 1 }),
    [weekStart],
  );

  const previousTimeSummaryView = queryView(
    useQuery({
      ...timeEntrySummaryOptions(
        workspaceId,
        userId,
        toISODate(prevWeekStart),
        toISODate(prevWeekEnd),
      ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      enabled: timeBillingEnabled,
    }),
  );

  const currentTimeView = canReviewTimeEntries
    ? teamTimeSummaryView
    : timeSummaryView;
  const teamTimeSummary =
    teamTimeSummaryView.type === "items"
      ? teamTimeSummaryView.items
      : undefined;
  const totalHoursThisWeek =
    currentTimeView.type === "items"
      ? ("viewerTotalMinutes" in currentTimeView.items
          ? currentTimeView.items.viewerTotalMinutes
          : currentTimeView.items.totalMinutes) / 60
      : null;

  const teamHeatmap = (() => {
    if (!teamTimeSummary) {
      return [];
    }

    return teamTimeSummary.members.map((member) => {
      const daily = Array.from({ length: 7 }, () => 0);
      for (const entry of member.daily) {
        const entryDate = Temporal.PlainDate.from(entry.dateWorked);
        const dayIdx = ((entryDate.dayOfWeek % 7) - firstWeekday + 7) % 7;
        daily[dayIdx] = (daily[dayIdx] ?? 0) + entry.totalMinutes / 60;
      }

      return {
        ...member,
        name: getDisplayName(member.name, member.email) ?? UNKNOWN_AUTHOR_LABEL,
        daily,
      };
    });
  })();

  const totalTeamHoursThisWeek = (teamTimeSummary?.totalTeamMinutes ?? 0) / 60;

  return (
    <div className={OVERVIEW_VIEW_CLASS}>
      <OverviewQueryFeedback
        flowRunsView={flowRunsDataView}
        viewsView={viewsView}
      />
      <OverviewFacts>
        {hasDocuments && (
          <OverviewFact
            link={viewLink(findViewByType("filesystem"))}
            text={t("workspaces.documentsCount", {
              count: data.documentCount,
            })}
          />
        )}
        {data.taskCount > 0 && (
          <OverviewFact
            link={viewLink(findViewByType("kanban"))}
            text={t("workspaces.tasksCount", { count: data.taskCount })}
          />
        )}
        {workflowsEnabled && activeFlowRunCount > 0 && (
          <OverviewFact
            link={{
              to: "/workspaces/$workspaceId/workflows",
              params: { workspaceId },
            }}
            text={t("workspaces.overview.runningWorkflows", {
              count: activeFlowRunCount,
            })}
          />
        )}
      </OverviewFacts>

      {!hasDocuments && (
        <OverviewSummary>
          {tWorkspaces("noDocuments")}
          <div className="flex flex-wrap items-center gap-2">
            <SharepointFirstUseImportAction
              size="sm"
              workspaceId={workspaceId}
            />
            <Button size="sm" variant="outline" onClick={openUploadPicker}>
              <UploadIcon />
              {tWorkspaces("uploadDocuments")}
            </Button>
          </div>
        </OverviewSummary>
      )}

      <div
        className={cn(
          "grid min-w-0 grid-cols-1 gap-x-12 gap-y-8",
          timeBillingEnabled && "@3xl:grid-cols-[minmax(0,1fr)_20rem]",
        )}
      >
        <div className="flex min-w-0 flex-col gap-8">
          {/* Upcoming tasks */}
          <EntityActions
            actions={[
              {
                label: t("tasks.newTask"),
                icon: <EntityKindIcon kind="task" />,
                disabled: createTaskOnce.pending,
                onClick: () => {
                  detached(handleCreateTask(), "overview-view.create-task");
                },
              },
            ]}
            label={t("tasks.newTask")}
            render={<section className="flex min-w-0 flex-col" />}
          >
            <OverviewSectionHeader
              actionDisabledReason={
                createTaskOnce.pending ? t("common.creating") : undefined
              }
              actionLabel={
                tasks.length > 0 ? t("common.add") : t("tasks.newTask")
              }
              onAction={() => {
                detached(handleCreateTask(), "overview-view.create-task");
              }}
              title={t("workspaces.overview.upcomingTasks")}
            />
            {(() => {
              if (tasks.length > 0) {
                return (
                  <ul className="flex min-w-0 flex-col">
                    {tasks.map((task, index) => (
                      <li key={task.entityId}>
                        <AgendaItem
                          isPast={isPast}
                          size={index === 0 ? "lead" : "row"}
                          statusAction={taskStatusAction(
                            task.entityId,
                            isTaskStatus(task.status) ? task.status : "open",
                          )}
                          task={task}
                          workspaceId={workspaceId}
                        />
                      </li>
                    ))}
                  </ul>
                );
              }
              return (
                <Heading level={3} tone="muted" variant="title">
                  {t("workspaces.overview.noUpcomingTasks")}
                </Heading>
              );
            })()}
          </EntityActions>
          <ActivityPanel key={workspaceId} workspaceId={workspaceId} />
        </div>

        {timeBillingEnabled && canReviewTimeEntries ? (
          <section className="flex min-w-0 flex-col">
            <OverviewSectionHeader
              actionLabel={t("common.logTime")}
              onAction={() => {
                detached(
                  navigate({
                    to: "/workspaces/$workspaceId/timesheets",
                    params: { workspaceId },
                  }),
                  "overview-view.navigate",
                );
              }}
              title={t("workspaces.overview.timeAndTeam")}
            />
            <OverviewTimeRead view={teamTimeSummaryView}>
              {(summary) =>
                isTeamWeekEmpty(summary) ? (
                  <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
                    <div className="overlap-stack">
                      {teamHeatmap
                        .slice(0, MAX_VISIBLE_TEAM_AVATARS)
                        .map((member) => (
                          <TooltipRoot key={member.userId}>
                            <TooltipTrigger
                              render={
                                <UserIdentityAvatar
                                  image={member.image}
                                  name={member.name}
                                />
                              }
                            />
                            <TooltipPopup>{member.name}</TooltipPopup>
                          </TooltipRoot>
                        ))}
                    </div>
                    {t("workspaces.overview.membersCount", {
                      count: teamHeatmap.length,
                    })}
                  </div>
                ) : (
                  <div className={"min-w-0"}>
                    <div
                      className={cn(TEAM_HEATMAP_GRID_CLASS, "border-b pb-2")}
                    >
                      <span />
                      {Array.from({ length: 7 }, (_, i) => (
                        <span
                          className="text-muted-foreground text-3xs text-center"
                          key={i}
                        >
                          {getLocaleDayLabel(i, firstWeekday)}
                        </span>
                      ))}
                      <span />
                    </div>
                    <div className="divide-y">
                      {(() => {
                        const maxDaily = maxOf([
                          ...teamHeatmap.flatMap((member) => member.daily),
                          0,
                        ]);
                        return teamHeatmap.map((member) => {
                          const total = member.daily.reduce(
                            (sum, hours) => sum + hours,
                            0,
                          );

                          return (
                            <div
                              className={cn(TEAM_HEATMAP_GRID_CLASS, "py-2")}
                              key={member.userId}
                            >
                              <UserIdentity
                                avatarClassName="size-5 shrink-0 text-[0.5rem]"
                                image={member.image}
                                name={member.name}
                                nameClassName="text-sm font-normal"
                              />
                              {member.daily.map((hours, dayIdx) => {
                                const dayLabel = getLocaleDayLabel(
                                  dayIdx,
                                  firstWeekday,
                                );
                                const opacity =
                                  maxDaily > 0 ? hours / maxDaily : 0;
                                const cell = (
                                  <div
                                    className={cn(
                                      "bg-primary/10 size-5 rounded-sm transition-transform",
                                      hours > 0 && "hover:scale-110",
                                    )}
                                    style={
                                      hours > 0
                                        ? {
                                            backgroundColor: `color-mix(in srgb, var(--color-primary) ${Math.round(opacity * 80 + 10)}%, transparent)`,
                                          }
                                        : undefined
                                    }
                                  />
                                );

                                if (hours === 0) {
                                  return (
                                    <div
                                      className="flex size-6 items-center justify-center"
                                      // oxlint-disable-next-line react/no-array-index-key -- daily is a fixed 7-slot week array.
                                      key={dayIdx}
                                    >
                                      {cell}
                                    </div>
                                  );
                                }

                                return (
                                  <div
                                    className="flex size-6 items-center justify-center"
                                    // oxlint-disable-next-line react/no-array-index-key -- daily is a fixed 7-slot week array.
                                    key={dayIdx}
                                  >
                                    <Popover>
                                      <TooltipRoot>
                                        <PopoverTrigger
                                          render={
                                            <TooltipTrigger
                                              render={
                                                <Button
                                                  aria-label={`${member.name}, ${dayLabel}: ${formatHours(hours)}`}
                                                  className="inline-flex size-6 items-center justify-center"
                                                  variant="plain"
                                                />
                                              }
                                            />
                                          }
                                        >
                                          {cell}
                                        </PopoverTrigger>
                                        <TooltipPopup>
                                          {formatHours(hours)}
                                        </TooltipPopup>
                                      </TooltipRoot>
                                      <PopoverPopup
                                        className="w-56"
                                        sideOffset={8}
                                      >
                                        <p className="text-muted-foreground p-2 text-xs font-medium">
                                          {member.name} · {dayLabel} ·{" "}
                                          {formatHours(hours)}
                                        </p>
                                      </PopoverPopup>
                                    </Popover>
                                  </div>
                                );
                              })}
                              <span className="text-muted-foreground text-end text-xs tabular-nums">
                                {total > 0 ? formatHours(total) : ""}
                              </span>
                            </div>
                          );
                        });
                      })()}
                    </div>
                    <div className="flex items-center justify-between gap-3 border-t pt-2.5">
                      <span className="text-muted-foreground text-xs">
                        {t("workspaces.overview.totalThisWeek")}
                      </span>
                      <span className="text-sm font-medium tabular-nums">
                        {formatHours(totalTeamHoursThisWeek)}
                      </span>
                    </div>
                  </div>
                )
              }
            </OverviewTimeRead>
          </section>
        ) : (
          /* Personal time */
          timeBillingEnabled && (
            <section className="flex min-w-0 flex-col">
              <OverviewSectionHeader
                actionLabel={t("common.logTime")}
                onAction={() => {
                  detached(
                    navigate({
                      to: "/workspaces/$workspaceId/timesheets",
                      params: { workspaceId },
                    }),
                    "overview-view.navigate",
                  );
                }}
                title={t("workspaces.overview.timeThisWeek")}
              />
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <div className="text-2xl font-light tracking-tight tabular-nums">
                    <OverviewTimeRead view={timeSummaryView}>
                      {(summary) => formatHours(summary.totalMinutes / 60)}
                    </OverviewTimeRead>
                  </div>
                </div>
                <OverviewTimeTrend
                  currentHours={totalHoursThisWeek}
                  view={previousTimeSummaryView}
                />
              </div>
            </section>
          )
        )}
      </div>
    </div>
  );
};

type OverviewQueryView = React.ComponentProps<typeof QueryViewFeedback>["view"];

type OverviewQueryFeedbackProps = {
  flowRunsView: OverviewQueryView;
  viewsView: OverviewQueryView;
};

const OverviewQueryFeedback = ({
  flowRunsView,
  viewsView,
}: OverviewQueryFeedbackProps) => (
  <>
    {/* A read still on its way has nothing to say above the page: the
        stat cards stand in for what it fills. */}
    <SettledQueryViewFeedback view={viewsView} />
    {flowRunsView.type !== "pending" && (
      <QueryViewFeedback view={flowRunsView} />
    )}
  </>
);

const OverviewSummary = ({ children }: { children: React.ReactNode }) => (
  <div
    className={cn(
      OVERVIEW_PANEL_CLASS,
      "text-muted-foreground flex min-h-16 flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm",
    )}
  >
    {children}
  </div>
);

type OverviewSectionHeaderProps = {
  title: string;
  actionLabel: string;
  actionDisabledReason?: string | undefined;
  onAction: () => void;
};

/** One header anatomy for every overview panel so side-by-side panels line up. */
const OverviewSectionHeader = ({
  title,
  actionLabel,
  actionDisabledReason,
  onAction,
}: OverviewSectionHeaderProps) => (
  <div className="mb-2 flex h-7 items-center justify-between gap-3">
    <Heading className="min-w-0" level={2} variant="label">
      <TruncatedText>{title}</TruncatedText>
    </Heading>
    <Button
      className="h-7 shrink-0"
      disabled={actionDisabledReason !== undefined}
      disabledReason={actionDisabledReason}
      onClick={onAction}
      size="sm"
      variant="ghost"
    >
      <PlusIcon className="size-3" />
      {actionLabel}
    </Button>
  </div>
);

type AgendaTask = {
  assignedTo: string | null;
  assignedToDeletedAt: string | null;
  assignedToImage: string | null;
  dueDate: string | null;
  entityId: string;
  name: string;
};

type AgendaItemProps = {
  isPast: (date: string) => boolean;
  /** The agenda is ordered by deadline, so its first item leads the page. */
  size: "lead" | "row";
  statusAction: ReturnType<ReturnType<typeof useTaskStatusAction>>;
  task: AgendaTask;
  workspaceId: string;
};

const AgendaItem = ({
  isPast,
  size,
  statusAction,
  task,
  workspaceId,
}: AgendaItemProps) => {
  const t = useTranslations();
  const { label } = useTaskDisplayName(task.name);
  const open = () =>
    useInspectorTabsStore.getState().openTask({
      taskId: task.entityId,
      workspaceId,
      label: task.name,
    });
  const isLead = size === "lead";
  const isOverdue = task.dueDate !== null && isPast(task.dueDate);
  return (
    <EntityActions
      actions={[
        { label, icon: <SquareCheckIcon />, onClick: open },
        statusAction,
      ]}
      label={label}
      render={
        <Button
          className="block w-full min-w-0"
          onClick={open}
          variant="plain"
        />
      }
    >
      <span
        className={cn(
          "hover:bg-accent/50 -mx-2 flex min-w-0 gap-3 rounded-md px-2",
          isLead ? "mb-2 flex-col gap-1 py-1" : "items-center py-2",
        )}
      >
        <TruncatedText
          className={cn(
            "min-w-0",
            isLead ? HEADING_VARIANT_CLASS_NAMES.title : "flex-1 text-sm",
          )}
          render={<span />}
        >
          <TaskName name={task.name} />
        </TruncatedText>
        <span className="text-muted-foreground flex shrink-0 items-center gap-x-3 text-sm">
          {task.dueDate !== null && (
            <span className={cn(isOverdue && "text-destructive")}>
              {getFormatter().dateTime(toDateTimeEpoch(task.dueDate), {
                ...DAY_AND_MONTH_FORMAT,
                timeZone: "UTC",
              })}
              {isOverdue && ` · ${t("tasks.overdue")}`}
            </span>
          )}
          {task.assignedTo !== null && (
            <PersonMentionLabel
              avatarClassName="size-4 text-[7px]"
              mention={{
                name: task.assignedTo,
                image: task.assignedToImage,
                deletedAt: task.assignedToDeletedAt,
              }}
            />
          )}
        </span>
      </span>
    </EntityActions>
  );
};
