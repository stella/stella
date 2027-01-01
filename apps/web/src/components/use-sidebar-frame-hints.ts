import { useState } from "react";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { rememberFrameHints } from "@/lib/account/presentation-prefs/frame-hints";

type SidebarFrame = {
  isCollapsed: boolean;
  isMobile: boolean;
  /** The matter the page loaded with, whose room the cookie may still hold. */
  loadedMatterId: string | undefined;
  /** `sidebarMatterRows` of the list, once it is read. */
  matterRows: string | undefined;
  unfoldedMatterId: string | null;
};

/**
 * Keeps how the sidebar's matters stand for the next page load. Returns what
 * an unfolded matter reports its height to.
 */
export const useSidebarFrameHints = ({
  isCollapsed,
  isMobile,
  loadedMatterId,
  matterRows,
  unfoldedMatterId,
}: SidebarFrame) => {
  const [measured, setMeasured] = useState<{
    matterId: string;
    room: number;
  } | null>(null);
  const matterRoom = (() => {
    if (matterRows === undefined) {
      return undefined;
    }
    if (measured !== null && measured.matterId === unfoldedMatterId) {
      // The rail has no room under its unfolded matter.
      return isCollapsed ? undefined : measured.room;
    }
    // Until its rows are read the room kept stays. Another matter has its own,
    // which nobody knows yet.
    return measured === null && unfoldedMatterId === loadedMatterId
      ? undefined
      : 0;
  })();
  useExternalSyncEffect(() => {
    // The phone's sheet is no first paint.
    if (matterRows !== undefined && !isMobile) {
      rememberFrameHints({ matterRows, sideRail: isCollapsed });
    }
  }, [isCollapsed, isMobile, matterRows]);
  useExternalSyncEffect(() => {
    if (matterRoom !== undefined && !isMobile) {
      rememberFrameHints({ matterRoom });
    }
  }, [isMobile, matterRoom]);
  return (matterId: string, room: number) =>
    // A row reports again with every new function it is handed, so the same
    // room must not draw again.
    setMeasured((last) =>
      last?.matterId === matterId && last.room === room
        ? last
        : { matterId, room },
    );
};
