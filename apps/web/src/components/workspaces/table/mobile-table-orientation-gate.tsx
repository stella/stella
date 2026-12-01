import { useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { OrientationGate } from "@stll/ui/orientation-gate";
import type { OrientationGateFit } from "@stll/ui/orientation-gate";

import { PendingText, useIntlMounted } from "@/components/pending-text";

type MobileTableOrientationGateProps = {
  /**
   * The table the reader's "show anyway" belongs to (a saved view, a results
   * table). Every gate drawn for it, its loading view's included, shares the
   * choice.
   */
  viewKey: string;
  /** The area the prompt fills: see `OrientationGate`. */
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
};

/**
 * A table on a phone held upright: a prompt to turn the phone sideways, with
 * a way to see the table upright anyway. The reader's choice holds for that
 * table until the page reloads, and lives only in this tab's memory. Its
 * words go through `PendingText`, so a table's loading view draws the same
 * gate. When and how the gate shows is `OrientationGate`'s.
 */
export const MobileTableOrientationGate = ({
  viewKey,
  fit,
  children,
}: MobileTableOrientationGateProps) => {
  const revealed = useSyncExternalStore(
    subscribeToRevealedTables,
    () => revealedTables.has(viewKey),
    () => false,
  );
  // Before the app's messages (a cold load's first paint) the button's words
  // are a bar, so it is drawn as a face nothing can press, not as a button
  // with no name.
  const canReveal = useIntlMounted();

  return (
    <OrientationGate
      contentLabel={
        <PendingText barClassName="w-12" id="workspaces.views.layouts.table" />
      }
      description={
        <PendingText
          barClassName="w-56"
          id="workspaces.table.portraitDescription"
        />
      }
      fit={fit}
      onReveal={
        canReveal
          ? () => {
              revealTable(viewKey);
            }
          : null
      }
      revealLabel={
        <PendingText barClassName="w-20" id="workspaces.table.portraitReveal" />
      }
      revealed={revealed}
      title={
        <PendingText barClassName="w-40" id="workspaces.table.portraitTitle" />
      }
    >
      {children}
    </OrientationGate>
  );
};

// The tables a reader asked to see upright in this page's lifetime.
const revealedTables = new Set<string>();
const revealListeners = new Set<() => void>();

const subscribeToRevealedTables = (listener: () => void) => {
  revealListeners.add(listener);
  return () => {
    revealListeners.delete(listener);
  };
};

const revealTable = (viewKey: string) => {
  if (revealedTables.has(viewKey)) {
    return;
  }
  revealedTables.add(viewKey);
  for (const listener of revealListeners) {
    listener();
  }
};
