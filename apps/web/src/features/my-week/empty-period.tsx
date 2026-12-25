import type { ReactNode } from "react";

/**
 * A day or week without entries on a page already in use. It only says so:
 * the action that adds one keeps its place above, where it also is on a day
 * that has entries.
 */
export const EmptyPeriod = ({ children }: { children: ReactNode }) => (
  <p className="text-muted-foreground rounded-xl border border-dashed px-4 py-10 text-center text-sm text-pretty">
    {children}
  </p>
);
