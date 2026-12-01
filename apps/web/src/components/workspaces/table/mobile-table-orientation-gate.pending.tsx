import type { ReactNode } from "react";

import { OrientationGateFace } from "@stll/ui/orientation-gate-face";
import type { OrientationGateFit } from "@stll/ui/orientation-gate-face";

import { PendingText } from "@/components/pending-text";
import { usePortraitRevealed } from "@/lib/workspaces/portrait-reveal-store";
import type { PortraitRevealRef } from "@/lib/workspaces/portrait-reveal-store";

/**
 * The phone gate's words, the same in a loading view and in the loaded table
 * (./mobile-table-orientation-gate.tsx). They go through `PendingText`, so a
 * loading view drawn before the app's messages shows bars in their place.
 */
export const MOBILE_TABLE_ORIENTATION_GATE_TEXT = {
  description: (
    <PendingText
      barClassName="w-56"
      id="workspaces.table.portraitDescription"
    />
  ),
  revealLabel: (
    <PendingText barClassName="w-20" id="workspaces.table.portraitReveal" />
  ),
  title: (
    <PendingText barClassName="w-40" id="workspaces.table.portraitTitle" />
  ),
} as const;

/**
 * A table's loading view on a phone held upright, as the loaded table will
 * draw it: the gate's face, its "show anyway" button a face nothing can
 * press, or, for a view the reader already chose to see upright, the table's
 * skeleton with no gate at all, so the prompt never flashes while the view
 * reloads.
 */
export const MobileTableOrientationGateFace = ({
  view,
  fit,
  children,
}: {
  /** The table the reader's choice belongs to: see `MobileTableOrientationGate`. */
  view: PortraitRevealRef;
  /** The area the prompt fills: see `OrientationGateFace`. */
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
}): ReactNode =>
  usePortraitRevealed(view) ? (
    children
  ) : (
    <OrientationGateFace {...MOBILE_TABLE_ORIENTATION_GATE_TEXT} fit={fit}>
      {children}
    </OrientationGateFace>
  );
