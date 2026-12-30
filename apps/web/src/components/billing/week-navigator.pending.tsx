import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronLeftIcon, ChevronRightIcon } from "@stll/ui/icons";

import { weekOf } from "@/components/billing/work-week.logic";
import { PendingDate, PendingText } from "@/components/pending-text";

export const WeekNavigatorFrame = ({
  today,
  previous,
  next,
  range,
}: {
  today: ReactNode;
  previous: ReactNode;
  next: ReactNode;
  range: ReactNode;
}) => (
  <div className="flex flex-wrap items-center gap-1">
    {today}
    {/* The arrows stay with the period they move, on a line of their own
        where a narrow screen has no room beside Today. */}
    <div className="flex items-center gap-1">
      {previous}
      <div className="flex min-w-36 justify-center tabular-nums">{range}</div>
      {next}
    </div>
  </div>
);

export const WeekNavigatorFace = ({ date }: { date?: string | undefined }) => {
  const week = date === undefined ? undefined : weekOf(date);
  return (
    <WeekNavigatorFrame
      today={
        <ButtonFace size="sm" variant="outline">
          <PendingText id="common.today" barClassName="w-9" />
        </ButtonFace>
      }
      previous={
        <ButtonFace size="icon-sm" variant="ghost">
          <DirectionalIcon className="size-4" icon={ChevronLeftIcon} />
        </ButtonFace>
      }
      range={
        <ButtonFace size="sm" variant="ghost">
          {week === undefined ? (
            <FaceLabelPending className="w-24" />
          ) : (
            <>
              <PendingDate date={week.start} />
              <span aria-hidden="true">–</span>
              <PendingDate date={week.end} />
            </>
          )}
        </ButtonFace>
      }
      next={
        <ButtonFace size="icon-sm" variant="ghost">
          <DirectionalIcon className="size-4" icon={ChevronRightIcon} />
        </ButtonFace>
      }
    />
  );
};
