// The frame of a setup screen: the stage its picture stands on, what it says,
// and the row its actions close it with. Context-free and light, so a loading
// view draws the same frame before the screen's own parts have arrived.

import { Fragment } from "react";
import type { ComponentProps, ReactNode } from "react";

import { keyedClausesOf } from "../lib/clauses";
import { cn } from "../lib/utils";
import { FlutedGlass } from "./fluted-glass";
import { Heading } from "./heading";

type SetupStageProps = ComponentProps<typeof FlutedGlass> & {
  children: ReactNode;
  /** The stage's size and place; it brings the glass and clips to itself. */
  className: string;
  /** Allows pointer interaction on the stage (e.g. clipboard practice while
   *  open) while keeping it out of the accessibility tree. Defaults to false. */
  interactive?: boolean;
};

/**
 * Where a setup screen shows the product: the brand's glass with the
 * screen's picture on it, beside the text or above it. Out of the
 * accessibility tree, as the text beside it says the same. The picture sizes
 * itself to the stage, not to the window, through container queries. Above
 * the text, where a picture is taller than its stage, it fades into the page
 * instead of ending in the middle of a line.
 */
export const SetupStage = ({
  children,
  className,
  interactive = false,
  ...glass
}: SetupStageProps) => (
  <div
    aria-hidden="true"
    className={cn("bg-muted relative overflow-hidden", className)}
    data-slot="setup-stage"
    inert={interactive ? undefined : true}
  >
    <FlutedGlass {...glass} />
    <div className="@container absolute inset-0">{children}</div>
    <div
      className="from-background absolute inset-x-0 bottom-0 h-20 bg-linear-to-t from-15% to-transparent md:hidden"
      data-slot="setup-stage-fade"
    />
  </div>
);

/**
 * What a setup screen says: its title, and one line that names what the
 * person gains. The line is required, so no screen asks without saying why.
 * The title breaks where its sentence does; without a clause to break at, its
 * lines are balanced.
 */
export const SetupHeading = ({
  className,
  reason,
  title,
}: {
  className?: string | undefined;
  reason: ReactNode;
  title: ReactNode;
}) => (
  <div className={className}>
    <Heading level={1} variant="display">
      {typeof title === "string" ? <Clauses text={title} /> : title}
    </Heading>
    <p className="text-muted-foreground mt-1 text-sm leading-relaxed text-pretty">
      {reason}
    </p>
  </div>
);

/** Each clause is one piece of the line: it moves to the next line whole, and
 *  only one wider than the line wraps, inside itself. */
const Clauses = ({ text }: { text: string }) =>
  keyedClausesOf(text).map(({ clause, key }) => (
    <Fragment key={key}>
      {key === 0 ? null : " "}
      <span className="inline-block">{clause}</span>
    </Fragment>
  ));

/** The row the actions close a screen with. A step longer than the screen
 *  scrolls under it, so what comes next, and the way around it, stay in view.
 *  `--setup-foot` is the space a frame leaves under it, at its scroll edge. */
export const SetupFooterRow = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) => (
  <div
    className={cn(
      "bg-background sticky bottom-0 z-10 mt-auto flex items-center justify-end gap-2 pt-5 pb-[var(--setup-foot,0px)]",
      className,
    )}
    data-slot="setup-footer"
  >
    {children}
  </div>
);
