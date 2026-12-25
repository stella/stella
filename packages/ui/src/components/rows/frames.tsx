import { useId } from "react";
import type { ReactNode } from "react";

import { AnimatedCount } from "../animated-count";
import { Heading } from "../heading";
import { InlineSkeleton } from "../skeleton";
import type { RowsPageProps, RowsSectionProps } from "./contract";

type FrameProps<T> = Omit<T, "action"> & { action?: ReactNode };
export const LabelText = ({
  label,
  long,
}: {
  label: RowsPageProps["title"];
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
/** A settings page: its heading, one line, one optional action, sections. */
export const PageFrame = ({
  action,
  children,
  description,
  title,
}: FrameProps<RowsPageProps>) => (
  <div
    className="mx-auto flex w-full max-w-(--rows-max-width) flex-col p-(--rows-page-inset)"
    data-slot="rows-page"
  >
    <header className="flex flex-wrap items-start gap-x-4 gap-y-3 pb-(--rows-header-gap)">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
        <Heading level={1} variant="title">
          <LabelText label={title} />
        </Heading>
        {description !== undefined && (
          <p className="text-muted-foreground text-sm text-pretty">
            <LabelText label={description} long />
          </p>
        )}
      </div>
      {action !== undefined && (
        <div className="flex shrink-0 items-center">{action}</div>
      )}
    </header>
    <div className="flex flex-col gap-(--rows-section-gap)">{children}</div>
  </div>
);

/** A titled group over one surface of hairline-divided rows. */
export const SectionFrame = ({
  action,
  children,
  count,
  description,
  footnote,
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
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <div className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
            {title !== undefined && (
              <Heading
                className="flex items-baseline gap-1.5"
                level={2}
                variant="label"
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
        <p className="text-muted-foreground px-(--rows-inset-x) text-xs text-pretty">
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
