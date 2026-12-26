import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/** The bar over the name; both answer when the step can be opened. */
export const STEP_FACE_CLASS = "flex flex-col items-start gap-1.5";

export type StepProgressFaceStep = {
  key: string;
  label: ReactNode;
};

export type StepProgressFaceProps<Step extends StepProgressFaceStep> = {
  steps: readonly Step[];
  /** The 0-based index of the open step; it and every step before it fill. */
  currentStep: number;
  /** Names the list for assistive technology. */
  label?: string | undefined;
  className?: string | undefined;
  /** Draws a step other than the open one around its bar and name. */
  renderStep?: ((face: ReactNode, step: Step) => ReactNode) | undefined;
};

const plainStep = (face: ReactNode) => (
  <div className={STEP_FACE_CLASS}>{face}</div>
);

/**
 * `StepProgress` without steps to open: light enough for a loading view, and
 * the one layout both draw.
 */
export const StepProgressFace = <Step extends StepProgressFaceStep>({
  className,
  currentStep,
  label,
  renderStep = plainStep,
  steps,
}: StepProgressFaceProps<Step>) => (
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
            data-slot="step-progress-name"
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
          {current ? plainStep(face) : renderStep(face, step)}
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
