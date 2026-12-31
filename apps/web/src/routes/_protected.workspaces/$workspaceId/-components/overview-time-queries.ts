import type { QueryClient } from "@tanstack/react-query";

import type { Temporal } from "@stll/time";

import { getWeekStart, toISODate } from "@/components/workspaces/entity-utils";
import { isTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { ensurePermissionGrant } from "@/lib/auth-queries";
import { prefetchRouteQuery } from "@/lib/react-query";
import {
  timeEntrySummaryOptions,
  timeEntryTeamSummaryOptions,
} from "@/lib/workspaces/queries/time-entries";

type OverviewTimeOptionsInput = {
  userId: string;
  weekStart: Temporal.PlainDate;
  workspaceId: string;
};

/*
 * The reads behind the overview's hours. The page and its loader name them
 * here, so what the loader waits for is what the page then draws.
 */

/** The member's own week. */
export const ownWeekTimeOptions = ({
  userId,
  weekStart,
  workspaceId,
}: OverviewTimeOptionsInput) =>
  timeEntrySummaryOptions(
    workspaceId,
    userId,
    toISODate(weekStart),
    toISODate(weekStart.add({ days: 6 })),
  );

/** The member's week before, for the trend. */
export const ownPreviousWeekTimeOptions = ({
  userId,
  weekStart,
  workspaceId,
}: OverviewTimeOptionsInput) =>
  timeEntrySummaryOptions(
    workspaceId,
    userId,
    toISODate(weekStart.subtract({ days: 7 })),
    toISODate(weekStart.subtract({ days: 1 })),
  );

/** The team's week, for who approves it. */
export const teamWeekTimeOptions = ({
  userId,
  weekStart,
  workspaceId,
}: OverviewTimeOptionsInput) =>
  timeEntryTeamSummaryOptions(
    workspaceId,
    userId,
    toISODate(weekStart),
    toISODate(weekStart.add({ days: 6 })),
  );

type PrefetchOverviewTimeInput = {
  locale: string;
  onError: (error: unknown) => void;
  queryClient: QueryClient;
  user: { activeOrganizationId: string; id: string };
  workspaceId: string;
};

/**
 * Settles the hours before the overview is drawn: they stand beside the work
 * and set how tall it is, so hours that come later move the whole page. A
 * failed read only reports; the card says so itself.
 */
export const prefetchOverviewTime = async ({
  locale,
  onError,
  queryClient,
  user,
  workspaceId,
}: PrefetchOverviewTimeInput): Promise<void> => {
  const [isEnabled, canRead, canReview] = await Promise.all([
    isTimeBillingRouteEnabled(queryClient, {
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
    ensurePermissionGrant({
      queryClient,
      permissions: { timeEntry: ["read"] },
    }),
    ensurePermissionGrant({
      queryClient,
      permissions: { timeEntry: ["approve"] },
    }),
  ]);
  if (!isEnabled || canRead === null) {
    return;
  }
  const week = {
    userId: user.id,
    weekStart: getWeekStart(locale),
    workspaceId,
  };
  if (canReview !== null) {
    await prefetchRouteQuery(queryClient, teamWeekTimeOptions(week), onError);
    return;
  }
  await Promise.all([
    prefetchRouteQuery(queryClient, ownWeekTimeOptions(week), onError),
    prefetchRouteQuery(queryClient, ownPreviousWeekTimeOptions(week), onError),
  ]);
};
