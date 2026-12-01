import type { ReactNode } from "react";

import { OrientationGate } from "@stll/ui/orientation-gate";
import type { OrientationGateFit } from "@stll/ui/orientation-gate";

import { PendingText } from "@/components/pending-text";
import { MOBILE_TABLE_ORIENTATION_GATE_TEXT } from "@/components/workspaces/table/mobile-table-orientation-gate.pending";
import {
  usePortraitRevealed,
  usePortraitRevealStore,
} from "@/lib/workspaces/portrait-reveal-store";
import type { PortraitRevealRef } from "@/lib/workspaces/portrait-reveal-store";

type MobileTableOrientationGateProps = {
  /**
   * The table the reader's "show anyway" belongs to (a saved view, a results
   * table). Every gate drawn for it, its loading view's face included, shares
   * the choice.
   */
  view: PortraitRevealRef;
  /** The area the prompt fills: see `OrientationGate`. */
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
};

/**
 * A loaded table on a phone held upright: a prompt to turn the phone
 * sideways, with a way to see the table upright anyway. The reader's choice
 * lives in the portrait reveal store: it holds until the page reloads and
 * goes with the view. A loading view draws `MobileTableOrientationGateFace`
 * (./mobile-table-orientation-gate.pending.tsx), which reads the same choice.
 * When and how the gate shows is `OrientationGate`'s.
 */
export const MobileTableOrientationGate = ({
  view,
  fit,
  children,
}: MobileTableOrientationGateProps) => {
  const revealed = usePortraitRevealed(view);
  const reveal = usePortraitRevealStore((state) => state.reveal);

  return (
    <OrientationGate
      {...MOBILE_TABLE_ORIENTATION_GATE_TEXT}
      contentLabel={
        <PendingText barClassName="w-12" id="workspaces.views.layouts.table" />
      }
      fit={fit}
      onReveal={() => {
        reveal(view);
      }}
      revealed={revealed}
    >
      {children}
    </OrientationGate>
  );
};
