import type { ReactNode } from "react";

import { RotateCwIcon, SmartphoneIcon } from "../icons";
import { cn } from "../lib/utils";
import { Heading } from "./heading";

/*
 * The orientation gate's layout, shared by `OrientationGate`
 * (./orientation-gate.tsx), which draws a button the reader presses, and
 * `OrientationGateFace` (./orientation-gate-face.tsx), which a loading view
 * draws with that button's face. Internal: neither the button nor the
 * component that loads it belongs in a loading view's import closure.
 */

/**
 * The area the prompt fills and centres itself in. `free-space` takes a flex
 * column's free space beside the content's siblings; `container` fills its
 * parent's whole height, for a gate that is all a scroll area holds.
 */
export type OrientationGateFit = "free-space" | "container";

const ORIENTATION_GATE_FIT_CLASS = {
  "free-space": "min-h-64 flex-1",
  container: "min-h-[max(--spacing(64),100%)]",
} as const satisfies Record<OrientationGateFit, string>;

/** The "show anyway" button's size and variant, and its face's. */
export const ORIENTATION_GATE_ACTION = {
  size: "sm",
  variant: "outline",
} as const;

/**
 * The prompt is for a phone, not for a narrow window: it needs the coarse
 * pointer as well as the portrait viewport below `md`, so a desktop browser
 * docked to the side of a screen keeps its content. Turning the phone hands
 * over to the content with no script, so the prompt also draws in a
 * server-rendered or loading view.
 */
export const OrientationGateFrame = ({
  title,
  description,
  action,
  revealed,
  contentStart,
  fit = "free-space",
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  /** The "show anyway" button, or its face. */
  action: ReactNode;
  revealed: boolean;
  /** Drawn first in the content once it is revealed (a focus target). */
  contentStart?: ReactNode;
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
}) => (
  <>
    {revealed ? null : (
      <div
        className={cn(
          "bg-background hidden flex-col items-center justify-center gap-4 px-6 py-8 text-center max-md:portrait:pointer-coarse:flex",
          ORIENTATION_GATE_FIT_CLASS[fit],
        )}
        data-slot="orientation-gate"
      >
        <RotateToLandscapeGlyph />
        <div className="max-w-72 space-y-1">
          <Heading level={2} variant="label">
            {title}
          </Heading>
          <p className="text-muted-foreground text-sm text-pretty">
            {description}
          </p>
        </div>
        {action}
      </div>
    )}
    {/* One wrapper in both states, so revealing the content keeps its tree
        (and the state inside it) instead of mounting it again. */}
    <div
      className={cn(
        "contents",
        revealed ? undefined : "max-md:portrait:pointer-coarse:hidden",
      )}
      data-slot="orientation-gate-content"
    >
      {revealed ? contentStart : null}
      {children}
    </div>
  </>
);

/**
 * A phone turning from portrait to landscape inside the arrow that says which
 * way: the two turn a quarter together, rest, fade and start again. Transform
 * and opacity only. Under reduced motion it is a still picture of the upright
 * phone in its arrow, which says the same thing.
 */
const RotateToLandscapeGlyph = () => (
  <span
    aria-hidden="true"
    className="text-muted-foreground relative flex size-14 shrink-0 items-center justify-center"
    data-slot="rotate-to-landscape-glyph"
  >
    <RotateCwIcon
      className="animate-rotate-hint absolute inset-0 size-full motion-reduce:animate-none"
      data-slot="rotate-to-landscape-arrow"
      strokeWidth={1.25}
    />
    <SmartphoneIcon
      className="animate-rotate-hint size-6 motion-reduce:animate-none"
      data-slot="rotate-to-landscape-device"
      strokeWidth={1.5}
    />
  </span>
);
