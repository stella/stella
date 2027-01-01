import type { ReactNode } from "react";

/*
 * The books page's frame, in both phases: the collections beside the books,
 * and over the books the line that names the open collection and filters it.
 */

export const LibraryRailFrame = ({
  children,
  label,
}: {
  children: ReactNode;
  label?: string;
}) => (
  <aside
    aria-label={label}
    className="bg-muted-subtle hidden w-56 shrink-0 flex-col border-e md:flex"
  >
    {children}
  </aside>
);

/** The rail's own rows: every book, and those in no collection. */
export const LibraryRailScopes = ({ children }: { children: ReactNode }) => (
  <div className="flex flex-col gap-0.5 p-2">{children}</div>
);

/** The collections' heading, with what adds one. */
export const LibraryRailHeading = ({
  action,
  children,
}: {
  action: ReactNode;
  children: ReactNode;
}) => (
  <div className="flex items-center justify-between border-t px-3 pt-2.5 pb-1">
    <span className="text-muted-foreground text-2xs font-medium">
      {children}
    </span>
    {action}
  </div>
);

export const LibraryFilterBarFrame = ({
  filters,
  title,
}: {
  filters: ReactNode;
  title: ReactNode;
}) => (
  <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
    <div className="flex min-w-0 items-center gap-2">{title}</div>
    <div className="flex items-center gap-2">{filters}</div>
  </div>
);
