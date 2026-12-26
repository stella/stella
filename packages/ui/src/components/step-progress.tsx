import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { Button } from "./button";

type StepProgressStep = {
  key: string;
  label: ReactNode;
  /** Opens the step. Without it the step is plain text, as the open one is. */
  onOpen?: (() => void) | undefined;
  /** Why the step cannot be opened right now, in the reader's terms. */
  disabledReason?: string | undefined;
};

type StepProgressProps = {
  steps: readonly StepProgressStep[];
  /** The 0-based index of the open step; it and every step before it fill. */
  currentStep: number;
  /** Names the list for assistive technology. */
  label?: string;
  className?: string;
};

/** The bar over the name; both answer when the step can be opened. */
const STEP_FACE_CLASS = "flex flex-col items-start gap-1.5";

/**
 * A multi-step flow's progress across the top: one bar and a short label per
 * step, filled up to the open step. A row too narrow for every name, such as
 * a phone's, shows the open step's alone; a screen reader still hears them
 * all. A step with `onOpen` is a button; a flow that only moves by its own
 * Back and Next leaves it out.
 */
export const StepProgress = ({
  className,
  currentStep,
  label,
  steps,
}: StepProgressProps) => (
  <ol
    aria-label={label}
    // Equal columns, until a name needs more: a name stays on one line, and
    // steps that do not fit side by side go on in a second row. On a wide
    // page they stand together at the start.
    className={cn(
      "@container flex flex-wrap items-start gap-x-2 gap-y-3 sm:gap-x-4",
      className,
    )}
    data-slot="step-progress"
  >
    {steps.map((step, index) => {
      const current = index === currentStep;
      const face = (
        <>
          <span
            aria-hidden="true"
            className={cn(
              "block h-1.5 w-12 max-w-full rounded-full",
              index <= currentStep ? "bg-foreground" : "bg-border",
            )}
          />
          <span
            className={cn(
              "text-2xs whitespace-nowrap",
              stepNameClass(index, currentStep),
              !current && "@max-sm:sr-only",
            )}
          >
            {step.label}
          </span>
        </>
      );
      return (
        <li
          aria-current={current ? "step" : undefined}
          className={cn(
            "relative flex max-w-40 flex-1 flex-col",
            current ? "min-w-fit" : "min-w-0 @sm:min-w-fit",
          )}
          key={step.key}
        >
          {current || step.onOpen === undefined ? (
            <div className={STEP_FACE_CLASS}>{face}</div>
          ) : (
            <Button
              // The fill reaches half the gap to each side, so the bar and
              // the name keep the edges of a step that is plain text.
              className={cn(
                STEP_FACE_CLASS,
                "not-aria-disabled:hover:bg-accent not-aria-disabled:active:bg-accent -mx-1 -my-2 rounded-md px-1 py-2 text-start sm:-mx-2 sm:px-2 pointer-coarse:min-h-11",
              )}
              disabled={step.disabledReason !== undefined}
              disabledReason={step.disabledReason}
              onClick={step.onOpen}
              variant="plain"
            >
              {face}
            </Button>
          )}
        </li>
      );
    })}
  </ol>
);

const stepNameClass = (index: number, currentStep: number) => {
  if (index === currentStep) {
    return "text-foreground font-medium";
  }
  return index < currentStep
    ? "text-muted-foreground"
    : "text-foreground-muted";
};
