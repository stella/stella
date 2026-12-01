import type { ReactNode } from "react";

import { OrientationGateFace } from "@stll/ui/orientation-gate-face";
import type { OrientationGateFit } from "@stll/ui/orientation-gate-face";

import { PendingText } from "@/components/pending-text";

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
 * A table's loading view on a phone held upright: the gate the loaded table
 * draws, so the prompt is there from the first paint, with its "show anyway"
 * button as a face nothing can press. The reader's choice lives in the table
 * store, which a loading view does not load; the loaded table reads it.
 */
export const MobileTableOrientationGateFace = ({
  fit,
  children,
}: {
  /** The area the prompt fills: see `OrientationGateFace`. */
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
}) => (
  <OrientationGateFace {...MOBILE_TABLE_ORIENTATION_GATE_TEXT} fit={fit}>
    {children}
  </OrientationGateFace>
);
