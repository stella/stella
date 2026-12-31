import type { ReactNode } from "react";

import type { TableContentMode } from "@stll/api-contract/public-law-table";
import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import {
  ArrowUpDownIcon,
  FilterIcon,
  SearchIcon,
  SlidersHorizontalIcon,
} from "@stll/ui/icons";
import { ViewToolbarChipFace } from "@stll/ui/view-toolbar-shell";

import { PendingText } from "@/components/pending-text";
import type { TranslationKey } from "@/i18n/types";

// The results toolbar's frame and the faces of its controls. A route's pending
// view fills the frame with the faces; the page fills the same frame with the
// controls (the filter popover, the find bar, the column chooser), so the row
// holds still when the page arrives.

type PublicLawResultsToolbarFaceProps = {
  /** What the reader can do with the whole result set, drawn last. */
  actions?: ReactNode | undefined;
  /**
   * What narrows the result set, drawn first: the filter popover's own
   * button. A node rather than props, so the toolbar owes nothing to the
   * facet model it never reads.
   */
  filters: ReactNode;
  /** Find-in-table: the shared bar, in the place a matter's toolbar keeps it. */
  find: ReactNode;
  /** The order control, or nothing where no order is the reader's to choose. */
  sort?: ReactNode | undefined;
  /** What the list is: a count, or what the query matched. */
  summary?: ReactNode | undefined;
  /** How the rows are shown: density, excerpt length and columns, in one menu. */
  view: ReactNode;
};

/**
 * What the reader does to a public-law result set, on one quiet line: how
 * large it is, what narrows and orders it, then finding, showing and asking.
 * The controls are one group, so a summary too long to share the line stands
 * above all of them and never between two.
 */
export const PublicLawResultsToolbarFace = ({
  actions,
  filters,
  find,
  sort,
  summary,
  view,
}: PublicLawResultsToolbarFaceProps) => (
  <div
    className="@container/results-toolbar flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
    data-slot="public-law-results-toolbar"
  >
    {summary !== undefined && (
      <div
        className="text-muted-foreground flex max-w-full min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs empty:hidden"
        data-slot="public-law-results-summary"
      >
        {summary}
      </div>
    )}
    <div className="flex min-h-7 max-w-full min-w-0 grow flex-wrap items-center gap-1">
      {filters}
      {sort}
      <div className="ms-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-1">
        {find}
        {view}
        {actions}
      </div>
    </div>
  </div>
);

export const TABLE_CONTENT_MODE_OPTIONS = [
  {
    value: "tight",
    labelKey: "workspaces.table.tightContent",
  },
  {
    value: "fit-content",
    labelKey: "workspaces.table.wrapContent",
  },
] as const satisfies readonly {
  value: TableContentMode;
  labelKey: TranslationKey;
}[];

// Every mode is offered, always: a control that silently dropped one would be
// a mode the reader cannot get back to.
type OfferedContentMode = (typeof TABLE_CONTENT_MODE_OPTIONS)[number]["value"];
true satisfies TableContentMode extends OfferedContentMode ? true : never;

/** The quiet word buttons of the row, on the page and while it loads. */
export const PUBLIC_LAW_TOOLBAR_BUTTON = {
  size: "xs",
  variant: "ghost",
} as const;

/** What the filter button says, with how many filters are on. */
export const PublicLawFiltersLabel = ({
  children,
  badge,
}: {
  children: ReactNode;
  /** The caller formats the active filter count in its locale. */
  badge: string | null;
}) => (
  <>
    <FilterIcon aria-hidden="true" className="size-3.5" />
    {children}
    {badge !== null && (
      <span className="bg-primary text-primary-foreground text-3xs inline-flex min-w-4 items-center justify-center rounded-full px-1 leading-4 font-medium tabular-nums">
        {badge}
      </span>
    )}
  </>
);

/** The filter button holds its place while its popover loads. */
export const PublicLawFiltersFace = () => (
  <ButtonFace className="shrink-0" {...PUBLIC_LAW_TOOLBAR_BUTTON}>
    <PublicLawFiltersLabel badge={null}>
      <PendingText barClassName="w-9" id="common.filters" />
    </PublicLawFiltersLabel>
  </ButtonFace>
);

/** The find bar's closed face: the bare icon its trigger shows. */
export const PublicLawFindFace = () => (
  <ButtonFace size="icon-xs" variant="ghost">
    <SearchIcon className="size-3.5" />
  </ButtonFace>
);

/** The view menu's word; a narrow row keeps the glyph alone. */
export const PublicLawViewLabel = ({ children }: { children: ReactNode }) => (
  <>
    <SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
    <span className="hidden @lg/results-toolbar:inline">{children}</span>
  </>
);

/** The view menu's button before the page is there. */
export const PublicLawViewFace = () => (
  <ButtonFace className="shrink-0" {...PUBLIC_LAW_TOOLBAR_BUTTON}>
    <PublicLawViewLabel>
      <PendingText barClassName="w-7" id="workspaces.views.view" />
    </PublicLawViewLabel>
  </ButtonFace>
);

/** The order control before its page is there: the value waits in place. */
export const PublicLawSortFace = () => (
  <ViewToolbarChipFace showSelectIcon>
    <ArrowUpDownIcon aria-hidden="true" className="size-3.5" />
    <FaceLabelPending className="w-14" />
  </ViewToolbarChipFace>
);
