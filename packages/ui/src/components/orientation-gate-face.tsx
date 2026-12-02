import type { ReactNode } from "react";

import { ButtonFace } from "./control-face";
import {
  ORIENTATION_GATE_ACTION,
  OrientationGateFrame,
} from "./orientation-gate-frame";
import type { OrientationGateFit } from "./orientation-gate-frame";

export type { OrientationGateFit } from "./orientation-gate-frame";

/**
 * `OrientationGate` (./orientation-gate.tsx) for a loading view: the same
 * prompt in the same box, its "show anyway" button a face nothing can press.
 * A loading view cannot know the reader's choice, so its content stays behind
 * the prompt until the loaded view, which does, replaces it.
 */
export const OrientationGateFace = ({
  title,
  description,
  revealLabel,
  fit,
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  revealLabel: ReactNode;
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
}) => (
  <OrientationGateFrame
    action={
      <ButtonFace
        size={ORIENTATION_GATE_ACTION.size}
        variant={ORIENTATION_GATE_ACTION.variant}
      >
        {revealLabel}
      </ButtonFace>
    }
    description={description}
    fit={fit}
    revealed={false}
    title={title}
  >
    {children}
  </OrientationGateFrame>
);
