import { useId } from "react";
import type { ReactNode } from "react";

import { ChevronRightIcon } from "../../icons";
import { AnimatedCount } from "../animated-count";
import { DirectionalIcon } from "../directional-icon";
import { Heading } from "../heading";
import { InlineSkeleton } from "../skeleton";
import type { RowLabel, RowsSectionProps } from "./contract";

type FrameProps<T> = Omit<T, "action"> & {
  action?: ReactNode;
  /** For the controls the footnote describes. */
  footnoteId?: string | undefined;
};
export const LabelText = ({
  label,
  long,
}: {
  label: RowLabel;
  long?: boolean;
}) =>
  typeof label === "string" ? (
    label
  ) : (
    <span
      aria-hidden="true"
      className="inline-flex h-[1lh] items-center align-top"
    >
      <InlineSkeleton
        className={long ? "h-[0.75em] w-64 max-w-full" : "h-[0.75em] w-32"}
      />
    </span>
  );
/** A titled group over one surface of hairline-divided rows. */
export const SectionFrame = ({
  action,
  children,
  count,
  description,
  footnote,
  footnoteId,
  title,
}: FrameProps<RowsSectionProps>) => {
  const titleId = useId();
  const headed =
    title !== undefined || description !== undefined || action !== undefined;
  return (
    <section
      aria-labelledby={title === undefined ? undefined : titleId}
      className="flex min-w-0 flex-col gap-(--rows-heading-gap)"
      data-slot="rows-section"
    >
      {headed && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1">
          <div className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
            {title !== undefined && (
              <Heading
                className="flex items-baseline gap-1.5"
                level={2}
                variant="section"
                id={titleId}
              >
                <LabelText label={title} />
                {count !== undefined && (
                  <span className="text-muted-foreground font-normal tabular-nums">
                    <AnimatedCount value={count} />
                  </span>
                )}
              </Heading>
            )}
          </div>
          {action}
          {description !== undefined && (
            <p className="text-muted-foreground text-desc basis-full text-pretty">
              <LabelText label={description} long />
            </p>
          )}
        </div>
      )}
      {/* A section with no rows yet (only its action) draws no empty
          surface. */}
      <ul
        className="bg-card ring-border divide-border flex flex-col divide-y overflow-hidden rounded-xl shadow-xs/5 ring-1 empty:hidden"
        data-slot="rows-surface"
      >
        {children}
      </ul>
      {footnote !== undefined && (
        <p
          className="text-muted-foreground px-(--rows-inset-x) text-xs text-pretty"
          id={footnoteId}
        >
          {footnote}
        </p>
      )}
    </section>
  );
};

// A row too narrow for its text and its control wraps the control under the
// text rather than squeezing the text.
export const ROW_BOX_CLASS =
  "flex min-h-(--rows-min-height) w-full flex-wrap items-center gap-x-3 gap-y-2 px-(--rows-inset-x) py-(--rows-inset-y) text-start";

export const ROW_TEXT_CLASS =
  "flex min-w-40 flex-1 basis-40 flex-col justify-center gap-0.5";

// A grid's lines: the text takes what the boxes leave, so a phone keeps the
// boxes beside it.
const GRID_LINE_CLASS =
  "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-(--rows-inset-x)";
export const GRID_HEADER_CLASS = `${GRID_LINE_CLASS} py-2`;
export const GRID_ROW_CLASS = `${GRID_LINE_CLASS} min-h-(--rows-min-height) gap-y-2 py-(--rows-inset-y)`;
export const GRID_COLUMN_LABEL_CLASS =
  "text-muted-foreground text-center text-xs leading-tight font-medium text-balance wrap-break-word";

export const GridCells = ({ children }: { children: ReactNode }) => (
  <span className="grid auto-cols-(--rows-grid-cell) grid-flow-col justify-items-center">
    {children}
  </span>
);

/** A row's title and line, wrapped the same before and after its data. */
export const ROW_TITLE_TEXT_CLASS =
  "text-sm font-medium text-pretty wrap-anywhere whitespace-pre-wrap";
export const ROW_DESCRIPTION_TEXT_CLASS =
  "text-muted-foreground text-desc text-pretty wrap-anywhere whitespace-pre-line";

type LinkRowFrameProps = {
  /** The row's title and line. */
  children: ReactNode;
  value?: ReactNode;
};

/** A row that opens more: its text, its value (under the text where they do
 *  not fit side by side), then the arrow that says so. */
export const LinkRowFrame = ({ children, value }: LinkRowFrameProps) => (
  <>
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-0.5">
      {children}
      {value !== undefined && (
        <span
          className="text-muted-foreground max-w-full min-w-0 text-sm wrap-anywhere tabular-nums"
          data-slot="rows-value"
        >
          {value}
        </span>
      )}
    </span>
    <DirectionalIcon
      className="text-muted-foreground size-4 shrink-0"
      icon={ChevronRightIcon}
    />
  </>
);
