import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronLeftIcon, ChevronRightIcon } from "@stll/ui/icons";

/** The month and its steps; the name lines up with the headline under it. */
export const MonthNavigatorFrame = ({
  month,
  next,
  previous,
  today,
}: {
  month: ReactNode;
  next: ReactNode;
  previous: ReactNode;
  today?: ReactNode;
}) => (
  <div className="text-muted-foreground -ms-2.5 flex items-center">
    {month}
    {previous}
    {next}
    {today}
  </div>
);

export const MonthNavigatorFace = () => (
  <MonthNavigatorFrame
    month={
      <ButtonFace size="sm" variant="ghost">
        <FaceLabelPending className="w-24" />
      </ButtonFace>
    }
    next={
      <ButtonFace size="icon-sm" variant="ghost">
        <DirectionalIcon className="size-4" icon={ChevronRightIcon} />
      </ButtonFace>
    }
    previous={
      <ButtonFace size="icon-sm" variant="ghost">
        <DirectionalIcon className="size-4" icon={ChevronLeftIcon} />
      </ButtonFace>
    }
  />
);
