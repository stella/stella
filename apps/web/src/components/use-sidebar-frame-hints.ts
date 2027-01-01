import { useState } from "react";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { rememberFrameHints } from "@/lib/account/presentation-prefs/frame-hints";

type SidebarFrame = {
  isCollapsed: boolean;
  isMobile: boolean;
  /** `sidebarMatterRows` of the list, once it is read. */
  matterRows: string | undefined;
};

/**
 * Keeps how the sidebar's matters stand for the next page load. Returns what
 * the unfolded matter reports its height to.
 */
export const useSidebarFrameHints = ({
  isCollapsed,
  isMobile,
  matterRows,
}: SidebarFrame) => {
  // Null until the unfolded matter's rows are read: the room kept stays.
  const [matterRoom, setMatterRoom] = useState<number | null>(null);
  useExternalSyncEffect(() => {
    // The phone's sheet is no first paint.
    if (matterRows !== undefined && !isMobile) {
      rememberFrameHints({ matterRows, sideRail: isCollapsed });
    }
  }, [isCollapsed, isMobile, matterRows]);
  useExternalSyncEffect(() => {
    // The rail has no room under its unfolded matter.
    if (matterRoom !== null && !isCollapsed && !isMobile) {
      rememberFrameHints({ matterRoom });
    }
  }, [isCollapsed, isMobile, matterRoom]);
  return setMatterRoom;
};
