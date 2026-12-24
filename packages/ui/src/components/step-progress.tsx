import type { ReactNode } from "react";

import { cn } from "../lib/utils";

type StepProgressStep = {
  key: string;
  label: ReactNode;
};

type StepProgressProps = {
  steps: readonly StepProgressStep[];
  /** The 0-based index of the open step; it and every step before it fill. */
  currentStep: number;
  /** Names the list for assistive technology. */
  label?: string;
  className?: string;
};

/**
 * A multi-step flow's progress across the top: one bar and a short label per
 * step, filled up to the open step. A row too narrow for every name, such as
 * a phone's, shows the open step's alone; a screen reader still hears them
 * all. Onboarding and guided setups share it.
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
    // steps that do not fit side by side go on in a second row.
    className={cn(
      "@container flex flex-wrap items-start gap-x-2 gap-y-3 sm:gap-x-4",
      className,
    )}
    data-slot="step-progress"
  >
    {steps.map((step, index) => (
      <li
        aria-current={index === currentStep ? "step" : undefined}
        className={cn(
          "relative flex flex-1 flex-col gap-1.5",
          index === currentStep ? "min-w-fit" : "min-w-0 @sm:min-w-fit",
        )}
        key={step.key}
      >
        <div
          aria-hidden="true"
          className={cn(
            "h-1.5 w-12 max-w-full rounded-full",
            index <= currentStep ? "bg-foreground" : "bg-border",
          )}
        />
        <span
          className={cn(
            "text-2xs whitespace-nowrap",
            index <= currentStep
              ? "text-muted-foreground"
              : "text-foreground-muted",
            index !== currentStep && "@max-sm:sr-only",
          )}
        >
          {step.label}
        </span>
      </li>
    ))}
  </ol>
);
