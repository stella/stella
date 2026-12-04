"use client";

import { useRef } from "react";
import type { ReactNode } from "react";

import { Button } from "./button";
import {
  ORIENTATION_GATE_ACTION,
  OrientationGateFrame,
} from "./orientation-gate-frame";
import type { OrientationGateFit } from "./orientation-gate-frame";

export type { OrientationGateFit } from "./orientation-gate-frame";

export type OrientationGateProps = {
  /** The gate's heading: what to do ("Rotate to landscape"). */
  title: ReactNode;
  /** One line on what the reader can do: turn the phone, or show it anyway. */
  description: ReactNode;
  /** The button that shows the content upright all the same. */
  revealLabel: ReactNode;
  /**
   * The content's name ("Table"). Once the reader has asked to see it, their
   * focus lands on it, at the start of the content, where the button they
   * pressed was.
   */
  contentLabel: ReactNode;
  /**
   * Whether the reader chose to see the content upright. The gate then steps
   * aside for good and the content renders at every orientation; the caller
   * owns how long that choice lasts.
   */
  revealed: boolean;
  /** Shows the content upright: the caller records the choice. */
  onReveal: () => void;
  /** The area the prompt fills and centres itself in; `free-space` by default. */
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
};

/**
 * Content too wide for a phone held upright (a table), behind a prompt to
 * turn the phone sideways, and a button that shows it upright anyway. The
 * prompt fills the area it is given (see `fit`) and centres itself in it, so
 * it sits in the middle of whatever is left below the caller's toolbar. A
 * loading view draws `OrientationGateFace` (@stll/ui/orientation-gate-face).
 */
export const OrientationGate = ({
  title,
  description,
  revealLabel,
  contentLabel,
  revealed,
  onReveal,
  fit,
  children,
}: OrientationGateProps) => {
  // Set by a press of the button, so focus follows that press only: content
  // that shows because the reader chose so earlier takes no focus.
  const revealPressedRef = useRef(false);

  return (
    <OrientationGateFrame
      action={
        <Button
          onClick={() => {
            revealPressedRef.current = true;
            onReveal();
          }}
          size={ORIENTATION_GATE_ACTION.size}
          variant={ORIENTATION_GATE_ACTION.variant}
        >
          {revealLabel}
        </Button>
      }
      contentStart={
        // The pressed button is gone with the gate; the reader's focus moves
        // to the start of what it showed rather than to the page.
        <span
          className="sr-only"
          data-slot="orientation-gate-content-start"
          ref={(node) => {
            if (node !== null && revealPressedRef.current) {
              revealPressedRef.current = false;
              node.focus({ preventScroll: true });
            }
          }}
          tabIndex={-1}
        >
          {contentLabel}
        </span>
      }
      description={description}
      fit={fit}
      revealed={revealed}
      title={title}
    >
      {children}
    </OrientationGateFrame>
  );
};
