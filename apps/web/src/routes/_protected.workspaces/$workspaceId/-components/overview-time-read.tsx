import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import type { QueryView } from "@/lib/query-view.logic";

import {
  type OverviewTimeKind,
  OverviewTimeListPending,
} from "./overview-view.pending";

type OverviewTimeReadProps<TData> = {
  /** Whose hours: the card keeps their room while they load. */
  kind: Exclude<OverviewTimeKind, "none">;
  /** How many the team is, for as many rows while its hours load. */
  people?: number | undefined;
  view: QueryView<TData, unknown>;
  children: (data: TData) => ReactNode;
};

export const OverviewTimeRead = <TData,>({
  kind,
  people,
  view,
  children,
}: OverviewTimeReadProps<TData>) => {
  const t = useTranslations();
  const readError = (error: unknown, retry: () => unknown) => (
    <div className="flex items-center gap-2" role="alert">
      <span className="text-destructive-foreground text-xs">
        {userErrorFromThrown(error, t("errors.actionFailed"))}
      </span>
      <Button
        onClick={() => {
          retry();
        }}
        size="xs"
        variant="ghost"
      >
        {t("common.retry")}
      </Button>
    </div>
  );
  switch (view.type) {
    case "pending":
      return (
        <div
          aria-label={t("common.loading")}
          className="flex flex-1 flex-col"
          role="status"
        >
          <OverviewTimeListPending kind={kind} people={people} />
        </div>
      );
    case "error":
      return readError(view.error, () =>
        detached(view.retry(), "overview-time-summary.retry"),
      );
    case "empty":
      return (
        <span className="text-muted-foreground text-xs">
          {t("common.noResults")}
        </span>
      );
    case "items":
      return (
        <>
          {view.refetchError !== undefined &&
            readError(view.refetchError, () =>
              detached(view.retry(), "overview-time-summary.retry"),
            )}
          {children(view.items)}
        </>
      );
    default:
      view satisfies never;
      return panic("Unhandled overview time summary state");
  }
};

type OverviewTimeTrendProps = {
  currentHours: number | null;
  view: QueryView<{ totalMinutes: number }, unknown>;
};

export const OverviewTimeTrend = ({
  currentHours,
  view,
}: OverviewTimeTrendProps) => {
  if (view.type !== "items" || view.refetchError !== undefined) {
    return null;
  }
  const previousHours = view.items.totalMinutes / 60;
  if (
    currentHours === null ||
    previousHours <= 0 ||
    currentHours === previousHours
  ) {
    return null;
  }
  return (
    <span
      className={cn(
        "text-xs font-medium",
        currentHours > previousHours
          ? "text-success-foreground"
          : "text-destructive-foreground",
      )}
    >
      {currentHours > previousHours ? "▲" : "▼"}{" "}
      {Math.round(
        Math.abs(((currentHours - previousHours) / previousHours) * 100),
      )}
      %
    </span>
  );
};
