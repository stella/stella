import type { ReactNode } from "react";

import { cn } from "@stll/ui/utils";

export type StepProgressStep = {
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
 * step, filled up to the open step. Onboarding and guided setups share it.
 */
export const StepProgress = ({
  className,
  currentStep,
  label,
  steps,
}: StepProgressProps) => (
  <ol aria-label={label} className={cn("flex items-start gap-4", className)}>
    {steps.map((step, index) => (
      <li
        aria-current={index === currentStep ? "step" : undefined}
        className="flex min-w-0 flex-1 flex-col gap-1.5"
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
            "text-2xs wrap-anywhere",
            index <= currentStep
              ? "text-muted-foreground"
              : "text-foreground-disabled",
          )}
        >
          {step.label}
        </span>
      </li>
    ))}
  </ol>
);
