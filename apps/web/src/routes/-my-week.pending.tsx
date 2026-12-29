import type { ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { ButtonFace } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { PlayIcon, PlusIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";

import { WeekNavigatorFace } from "@/components/billing/week-navigator.pending";
import { plainWeekDate, weekOf } from "@/components/billing/work-week.logic";
import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import {
  MyWeekDaySkeleton,
  MyWeekTotalsSkeleton,
} from "@/features/my-week/my-week-day.pending";
import { WeekStripSkeleton } from "@/features/my-week/week-strip.pending";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

export const MyWeekShell = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full flex-col">{children}</div>
);

export const MyWeekHeaderFrame = ({
  title,
  totals,
  link,
  navigator,
  actions,
}: {
  title: ReactNode;
  totals: ReactNode;
  /** Another page of the same time, beside the title. */
  link?: ReactNode;
  navigator: ReactNode;
  actions?: ReactNode;
}) => (
  <header className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-4 py-1.5">
    <div className="flex min-w-0 items-center justify-between gap-3 max-sm:w-full">
      <div className="min-w-0">
        <Heading level={1} variant="label">
          {title}
        </Heading>
        <div className="text-muted-foreground text-xs tabular-nums">
          {totals}
        </div>
      </div>
      {link}
    </div>
    {/* Actions come and go with the week, so the navigator keeps the end of
        the row, and on a phone the first line. */}
    <div className="flex flex-wrap items-center gap-2 max-sm:flex-wrap-reverse">
      {actions}
      {navigator}
    </div>
  </header>
);

export const MyWeekPending = framePendingView(() => {
  const date = useSearch({ strict: false, select: (search) => search.date });
  const pendingDate = plainWeekDate(date);
  const queryClient = usePendingCache();
  const canLogTime =
    queryClient !== null &&
    cachedRoleGrants(queryClient, { timeEntry: ["create"] });
  return (
    <MyWeekShell>
      <MyWeekHeaderFrame
        title={<PendingText id="timesheets.week.title" />}
        totals={<MyWeekTotalsSkeleton />}
        navigator={<WeekNavigatorFace date={pendingDate} />}
        link={
          <ButtonFace size="sm" variant="link">
            <PendingText id="billing.timeReport.title" />
          </ButtonFace>
        }
      />
      <WeekStripSkeleton
        week={pendingDate === undefined ? undefined : weekOf(pendingDate)}
        selectedDate={pendingDate}
      />
      <ScrollArea className="min-h-0 flex-1">
        <MyWeekDaySkeleton
          action={
            canLogTime && (
              <>
                <ButtonFace size="sm" variant="outline">
                  <PlayIcon />
                  <PendingText id="billing.startTimer" />
                </ButtonFace>
                <ButtonFace size="sm" variant="default">
                  <PlusIcon />
                  <PendingText id="common.logTime" />
                </ButtonFace>
              </>
            )
          }
          date={pendingDate}
        />
      </ScrollArea>
    </MyWeekShell>
  );
});
