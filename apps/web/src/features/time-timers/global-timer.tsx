import type { ComponentType } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";

import { useHasMounted } from "@stll/ui/effects";

import { framePart } from "@/components/frame-part";
import { timeTimersOptions } from "@/features/time-timers/queries";
import type { TimerHeaderChipProps } from "@/features/time-timers/timer-controls";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingDecision } from "@/hooks/use-time-billing-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";

const HeaderChip = framePart(async () => {
  const { TimerHeaderChip } =
    await import("@/features/time-timers/timer-controls");
  return { default: TimerHeaderChip };
}, "quiet");

const NavControls = framePart(async () => {
  const { TimerNavControls } =
    await import("@/features/time-timers/timer-controls");
  return { default: TimerNavControls };
}, "quiet");

const useTimersReady = () => {
  const decision = useTimeBillingDecision();
  const canRead = usePermissions({ timeEntry: ["read"] });
  return decision === true && canRead;
};

type GlobalTimerProps = TimerHeaderChipProps & {
  /** The timer surface; tests pass a fake to observe the wrapper alone. */
  Content?: ComponentType<TimerHeaderChipProps>;
};

/** The shell's timer: its request, and the header chip on narrow layouts. */
export const GlobalTimer = ({
  mode,
  Content = HeaderChip,
}: GlobalTimerProps) => {
  const ready = useTimersReady();
  const user = useAuthenticatedUser();
  // Start the timers request with the flag, not after the lazy chunk loads:
  // waiting for the chunk adds a sequential network round to every page.
  // Chrome fetches still wait for mount (see useChromeQuery).
  const mounted = useHasMounted();
  useInfiniteQuery({
    ...timeTimersOptions(user.activeOrganizationId, user.id),
    enabled: mounted && ready,
  });
  if (!ready) {
    return null;
  }
  // Nothing holds the chip's place: most pages open with no timer.
  return (
    <Content key={`${user.activeOrganizationId}:${user.id}`} mode={mode} />
  );
};

/** The timer controls of the sidebar's Timesheets row. */
export const TimesheetsNavTimer = () => {
  const ready = useTimersReady();
  const user = useAuthenticatedUser();
  if (!ready) {
    return null;
  }
  return <NavControls key={`${user.activeOrganizationId}:${user.id}`} />;
};
