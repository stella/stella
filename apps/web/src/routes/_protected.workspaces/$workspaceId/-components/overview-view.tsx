import type * as React from "react";
import { useMemo, useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";

import { Temporal } from "@stll/time";
import { useMountEffect } from "@stll/ui/effects";
import { openFilePicker } from "@stll/ui/file-picker";
import { cn } from "@stll/ui/utils";

import { isTerminalFlowRunStatus } from "@/components/flows/flow-meta";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { getWeekStart, toISODate } from "@/components/workspaces/entity-utils";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { useWorkflowsPreviewEnabled } from "@/hooks/use-workflows-preview";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";
import { overviewOptions } from "@/lib/workspaces/queries";
import { flowRunsOptions } from "@/lib/workspaces/queries/flow-runs";
import {
  timeEntrySummaryOptions,
  timeEntryTeamSummaryOptions,
} from "@/lib/workspaces/queries/time-entries";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { ActivityPanel } from "@/routes/_protected.workspaces/$workspaceId/-components/activity/activity-panel";
import {
  OVERVIEW_GRID_CLASS,
  OVERVIEW_GRID_WITH_TIME_CLASS,
  OVERVIEW_VIEW_CLASS,
} from "@/routes/_protected.workspaces/$workspaceId/-components/overview-view.pending";

import { OverviewAgenda } from "./overview-agenda";
import { OverviewDocuments } from "./overview-documents";
import { OverviewOwnTime, OverviewTeamTime } from "./overview-time";
import { OverviewTimeTrend } from "./overview-time-read";

type OverviewViewProps = {
  workspaceId: string;
};

// ── Main component ───────────────────────────────────────

export const OverviewView = ({ workspaceId }: OverviewViewProps) => {
  const workflowsEnabled = useWorkflowsPreviewEnabled();
  const canReadTimeEntries = usePermissions({ timeEntry: ["read"] });
  const canReviewTimeEntries = usePermissions({ timeEntry: ["approve"] });
  const timeBillingEnabled = useTimeBillingRouteEnabled() && canReadTimeEntries;
  const locale = useFormattingLocale();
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
      enabled: timeBillingEnabled && !canReviewTimeEntries,
    }),
  );

  const ownMinutes =
    timeSummaryView.type === "items"
      ? timeSummaryView.items.totalMinutes
      : null;

  return (
    <div className={OVERVIEW_VIEW_CLASS}>
      <OverviewQueryFeedback
        flowRunsView={flowRunsDataView}
        viewsView={viewsView}
      />
      <div
        className={cn(
          OVERVIEW_GRID_CLASS,
          timeBillingEnabled && OVERVIEW_GRID_WITH_TIME_CLASS,
        )}
      >
        <div className="flex min-w-0 flex-col gap-8">
          <OverviewAgenda
            runningWorkflowCount={workflowsEnabled ? activeFlowRunCount : 0}
            tasks={data.upcomingAgenda}
            tasksViewId={findViewByType("kanban")?.id}
            totalCount={data.taskCount}
            workspaceId={workspaceId}
          />
          <OverviewDocuments
            documentCount={data.documentCount}
            filesViewId={findViewByType("filesystem")?.id}
            onUpload={openUploadPicker}
            recent={data.recentEntities}
            workspaceId={workspaceId}
          />
        </div>
        {timeBillingEnabled && canReviewTimeEntries && (
          <OverviewTeamTime
            view={teamTimeSummaryView}
            weekStart={weekStart}
            workspaceId={workspaceId}
          />
        )}
        {timeBillingEnabled && !canReviewTimeEntries && (
          <OverviewOwnTime
            trend={
              <OverviewTimeTrend
                currentHours={ownMinutes === null ? null : ownMinutes / 60}
                view={previousTimeSummaryView}
              />
            }
            view={timeSummaryView}
            workspaceId={workspaceId}
          />
        )}
      </div>
      <ActivityPanel key={workspaceId} workspaceId={workspaceId} />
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
