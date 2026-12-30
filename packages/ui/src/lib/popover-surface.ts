/**
 * The surface a popover stands on: its ground, edge, radius and shadow. Shared
 * with a panel that hangs from a control as a popover does but stays in its
 * host's own layout.
 */
export const POPOVER_SURFACE_CLASS_NAME =
  "bg-popover text-popover-foreground rounded-lg border shadow-popup not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-edge";
