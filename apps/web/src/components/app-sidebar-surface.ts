import type { CSSProperties } from "react";

import { panic } from "better-result";

import { MATTER_TINT_GROUND, matterTint } from "@stll/ui/matter-colors";

/**
 * What the app sidebar paints. Each shell passes one explicitly; the fill is
 * computed here and set on the sidebar's own element, so it never depends on a
 * variable an ancestor may or may not define. A content-based tint is a new
 * member of this union, never a class a route passes in.
 */
export type AppSidebarSurface =
  { type: "untinted" } | { type: "matter"; color: string };

export const UNTINTED_APP_SIDEBAR_SURFACE = {
  type: "untinted",
} as const satisfies AppSidebarSurface;

/** The surface for a frame that may have a matter in scope. */
export const appSidebarSurfaceOf = (
  matterColor: string | null,
): AppSidebarSurface =>
  matterColor === null
    ? UNTINTED_APP_SIDEBAR_SURFACE
    : { type: "matter", color: matterColor };

const appSidebarFill = (surface: AppSidebarSurface): string => {
  switch (surface.type) {
    case "untinted":
      return MATTER_TINT_GROUND.chrome;
    case "matter":
      return matterTint(surface.color, MATTER_TINT_GROUND.chrome);
    default:
      surface satisfies never;
      return panic(`Unhandled app sidebar surface: ${String(surface)}`);
  }
};

type AppSidebarSurfaceProps = {
  style: CSSProperties & { "--soft-surface-fill": string };
  surface: "soft";
};

/**
 * The props that paint a sidebar's surface: Soft over the surface's fill,
 * drawn by the shared sidebar on its own panel.
 */
export const appSidebarSurfaceProps = (
  surface: AppSidebarSurface,
): AppSidebarSurfaceProps => ({
  style: { "--soft-surface-fill": appSidebarFill(surface) },
  surface: "soft",
});
