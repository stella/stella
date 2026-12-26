import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { Button } from "./button";
import { STEP_FACE_CLASS, StepProgressFace } from "./step-progress-face";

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

const renderStep = (
  face: ReactNode,
  { disabledReason, onOpen }: StepProgressStep,
) =>
  onOpen === undefined ? (
    <div className={STEP_FACE_CLASS}>{face}</div>
  ) : (
    <Button
      // The fill reaches half the gap to each side, so the bar and the name
      // keep the edges of a step that is plain text.
      className={cn(
        STEP_FACE_CLASS,
        "not-aria-disabled:hover:bg-accent not-aria-disabled:active:bg-accent -mx-1 -my-2 rounded-md px-1 py-2 text-start sm:-mx-2 sm:px-2 pointer-coarse:min-h-11",
      )}
      disabled={disabledReason !== undefined}
      disabledReason={disabledReason}
      onClick={onOpen}
      variant="plain"
    >
      {face}
    </Button>
  );

/**
 * A multi-step flow's progress across the top: one bar and a short label per
 * step, filled up to the open step. A row too narrow for every name, such as
 * a phone's, shows the open step's alone; a screen reader still hears them
 * all. A step with `onOpen` is a button; a flow that only moves by its own
 * Back and Next leaves it out. A loading view draws `StepProgressFace`.
 */
export const StepProgress = (props: StepProgressProps) => (
  <StepProgressFace {...props} renderStep={renderStep} />
);
