"use client";

import { useRef } from "react";
import type { ReactNode } from "react";

import { RotateCwIcon, SmartphoneIcon } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { ButtonFace } from "./control-face";

export type OrientationGateProps = {
  /** The gate's heading: what to do ("Rotate to landscape"). */
  title: ReactNode;
  /** One line on why the content wants the wider screen. */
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
  /**
   * Shows the content. `null` while the gate's words are not there yet (a
   * loading view drawn before the app's messages): the button is then a face
   * of the same box that nothing can press, never a control with no name.
   */
  onReveal: (() => void) | null;
  /**
   * The area the prompt fills and centres itself in. `free-space` (the
   * default) takes a flex column's free space beside the content's siblings;
   * `container` fills its parent's whole height, for a gate that is all a
   * scroll area holds.
   */
  fit?: OrientationGateFit | undefined;
  children: ReactNode;
};

export type OrientationGateFit = "free-space" | "container";

const ORIENTATION_GATE_FIT_CLASS = {
  "free-space": "min-h-64 flex-1",
  container: "min-h-[max(--spacing(64),100%)]",
} as const satisfies Record<OrientationGateFit, string>;

/**
 * Content too wide for a phone held upright (a table), behind a prompt to
 * turn the phone sideways. The prompt is for a phone, not for a narrow
 * window: it needs the coarse pointer as well as the portrait viewport below
 * `md`, so a desktop browser docked to the side of a screen keeps its
 * content. Turning the phone hands over to the content with no script, so
 * the prompt also draws in a server-rendered or loading view.
 *
 * The prompt fills the area it is given (see `fit`) and centres itself in
 * it, so it sits in the middle of whatever is left below the caller's
 * toolbar.
 */
export const OrientationGate = ({
  title,
  description,
  revealLabel,
  contentLabel,
  revealed,
  onReveal,
  fit = "free-space",
  children,
}: OrientationGateProps) => {
  // Set by a press of the button, so focus follows that press only: content
  // that shows because the reader chose so earlier takes no focus.
  const revealPressedRef = useRef(false);

  return (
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
            <h2 className="text-sm font-medium text-balance">{title}</h2>
            <p className="text-muted-foreground text-sm text-pretty">
              {description}
            </p>
          </div>
          {onReveal === null ? (
            <ButtonFace
              size={REVEAL_BUTTON.size}
              variant={REVEAL_BUTTON.variant}
            >
              {revealLabel}
            </ButtonFace>
          ) : (
            <Button
              onClick={() => {
                revealPressedRef.current = true;
                onReveal();
              }}
              size={REVEAL_BUTTON.size}
              variant={REVEAL_BUTTON.variant}
            >
              {revealLabel}
            </Button>
          )}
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
        {revealed ? (
          // The pressed button is gone with the gate; the reader's focus
          // moves to the start of what it showed rather than to the page.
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
        ) : null}
        {children}
      </div>
    </>
  );
};

/** The "show anyway" button, and its face while it cannot be pressed. */
const REVEAL_BUTTON = { size: "sm", variant: "outline" } as const;

/**
 * A phone turning from portrait to landscape inside the arrow that says which
 * way: the two turn a quarter together, rest, fade and start again. Transform
 * and opacity only. Under reduced motion it is a still picture of the upright
 * phone in its arrow, which says the same thing.
 */
export const RotateToLandscapeGlyph = ({
  className,
}: {
  className?: string | undefined;
}) => (
  <span
    aria-hidden="true"
    className={cn(
      "text-muted-foreground relative flex size-14 shrink-0 items-center justify-center",
      className,
    )}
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
