type VersionRefreshBoundary = {
  currentPathname: string;
  detectedPathname: string;
  isReloadHeld: boolean;
};

/**
 * A pathname change means TanStack Router accepted the navigation after any
 * route-owned unsaved-work blockers ran. Query and hash changes stay within
 * the current working surface and are not sufficient reload boundaries.
 * Work that outlives the route (a chat draft) still defers the reload.
 */
export const shouldRefreshAfterNavigation = ({
  currentPathname,
  detectedPathname,
  isReloadHeld,
}: VersionRefreshBoundary): boolean =>
  currentPathname !== detectedPathname && !isReloadHeld;

type HiddenRefreshBoundary = {
  visibilityState: DocumentVisibilityState;
  isReloadHeld: boolean;
};

/**
 * A hidden tab with nothing typed or unsaved can reload without the user
 * seeing it or losing work.
 */
export const shouldRefreshWhenHidden = ({
  visibilityState,
  isReloadHeld,
}: HiddenRefreshBoundary): boolean =>
  visibilityState === "hidden" && !isReloadHeld;
