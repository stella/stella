import type { ReactNode } from "react";

/**
 * A day, week or month without entries on a page already in use. It only says
 * so: the action that adds one keeps its place above, where it also is on a
 * day that has entries. Where the last entry lies elsewhere, `action` leads
 * there.
 */
export const EmptyPeriod = ({
  action,
  children,
}: {
  action?: ReactNode;
  children: ReactNode;
}) => (
  <div className="text-muted-foreground flex flex-wrap items-center justify-center gap-x-3 gap-y-2 rounded-xl border border-dashed px-4 py-10 text-center text-sm text-pretty">
    <p>{children}</p>
    {action}
  </div>
);
