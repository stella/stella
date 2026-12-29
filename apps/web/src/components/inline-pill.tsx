import type {
  HTMLAttributes,
  MouseEventHandler,
  ReactElement,
  ReactNode,
} from "react";

import { Button } from "@stll/ui/button";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CHIP_LINE_CLEARANCE_CLASS,
  CHIP_PILL_CLASS,
  CHIP_PILL_MAX_WIDTH_CLASS,
  CHIP_WRAP_HEIGHT_CLASS,
} from "@/components/chip-scale";
import type { ChipScale } from "@/components/chip-scale";
import Tooltip from "@/components/tooltip";

/**
 * Inline annotation pill. Renders a small in-flow chip that sits
 * inside paragraph text — mention chips (case-law decisions,
 * entity refs, workspace refs, folio block citations) and
 * round-tripped anonymization pills all funnel through here so
 * the visual contract stays consistent.
 *
 * Two visual concerns are split:
 *
 *  - `tone` picks the colour pair (accent for references, success
 *    for anonymized values).
 *  - `size` picks the scale from `chip-scale.ts`. `"text"` (default)
 *    inherits the surrounding font size and weight and sizes in `em`
 *    so the pill reads as part of its sentence; `"row"` uses the fixed
 *    20px control-row scale shared with attachment chips and context lines.
 *
 * `onActivate` toggles the rendered element: present → focusable
 * `<button type="button">`, absent → `<span>`. `tooltip` wires the
 * shared `<Tooltip>` so hover, focus, and long-press all surface
 * the same content.
 *
 * Not for: external HTTP links (those stay as underlined inline
 * text, no box) or the source-chip tray above message bodies
 * (different shell shape and lives outside the prose flow).
 */
type InlinePillTone = "accent" | "info" | "success";

type InlinePillProps = {
  tone?: InlinePillTone;
  size?: ChipScale;
  leadingIcon?: ReactNode;
  tooltip?: ReactNode;
  /**
   * Clamp the pill to its scale's line bound (14rem in a row, 16em in
   * running text) or its line, whichever is narrower, and ellipsis the
   * label inside. Mention chips set this; anonymized values do not.
   */
  truncate?: boolean;
  onActivate?: MouseEventHandler<HTMLElement> | undefined;
  /**
   * Override the accessible name when the visible text alone
   * doesn't communicate the affordance — anonymized pills set
   * this to "Sent to the model as [PERSON_1]." so screen readers
   * pick up the placeholder, not just the rehydrated name.
   */
  ariaLabel?: string;
  className?: string;
  children: ReactNode;
} & Pick<HTMLAttributes<HTMLElement>, "style" | "title"> &
  Record<`data-${string}`, string | undefined>;

const TONE_BASE: Record<InlinePillTone, string> = {
  accent: "bg-accent text-accent-foreground",
  info: "bg-info/12 text-info",
  success: "bg-success/12 text-success",
};

const TONE_INTERACTIVE: Record<InlinePillTone, string> = {
  accent: "hover:bg-accent/80",
  info: "hover:bg-info/20",
  success: "hover:bg-success/20",
};

// Text-scale pills align to the surrounding text baseline (driven by the
// zero-width `::before` strut for single-line pills and the text's first line
// for wrapping pills); row-scale pills centre vertically inside control rows.
const BASE = "inline-flex items-center";

export const InlinePill = ({
  tone = "accent",
  size = "text",
  leadingIcon,
  tooltip,
  truncate = false,
  onActivate,
  ariaLabel,
  className,
  children,
  style,
  title,
  ...dataAttrs
}: InlinePillProps): ReactElement => {
  const clickable = onActivate !== undefined;
  const hint =
    tooltip === undefined ||
    tooltip === null ||
    tooltip === "" ||
    tooltip === false
      ? title
      : tooltip;
  const hasHint = hint !== undefined && hint !== "";
  const wrapsInText = size === "text" && !truncate;
  const alignClass = size === "text" ? "align-baseline" : "align-middle";
  // A tooltip-bearing pill must be keyboard-focusable so screen-
  // reader users (and tab users) can pop the placeholder content,
  // even when the pill itself doesn't trigger an action. Base UI's
  // Tooltip.Trigger reliably attaches hover/focus handlers to a
  // native `<button>`; attaching to a non-focusable element loses
  // the focus path entirely.
  const renderAsButton = clickable || hasHint;

  // The inner label owns truncation; TruncatedText lets it shrink inside
  // the flex pill and shows the cut label unless the pill's own tooltip
  // already answers the pointer. A label with a hint of its own would be a
  // second tooltip trigger inside the pill's, and the inner one takes the
  // hover: over the label, the pill's tooltip never opened.
  const body = (
    <>
      {leadingIcon}
      {truncate ? (
        <TruncatedText hint={!hasHint}>{children}</TruncatedText>
      ) : (
        <span>{children}</span>
      )}
    </>
  );

  const sharedClass = cn(
    BASE,
    alignClass,
    TONE_BASE[tone],
    wrapsInText ? CHIP_WRAP_HEIGHT_CLASS : CHIP_PILL_CLASS[size],
    // The line bound keeps a long label inside a narrow composer or bubble;
    // the 1ch it leaves free holds the space and caret after the chip, which
    // would otherwise wrap onto a line of their own.
    truncate && !renderAsButton && CHIP_PILL_MAX_WIDTH_CLASS[size],
    renderAsButton && cn("max-w-full", TONE_INTERACTIVE[tone]),
    className,
  );

  // Local binding keeps `CHIP_LINE_CLEARANCE_CLASS` as the single owner while
  // staying readable to design-system lint on `@stll/ui/button`.
  const buttonClass = cn(
    "inline-flex max-w-full min-w-0",
    alignClass,
    CHIP_LINE_CLEARANCE_CLASS,
    truncate && CHIP_PILL_MAX_WIDTH_CLASS[size],
    // Annotation-only pills (no click handler) signal "this is
    // informational, hover to see more" rather than "click to
    // activate". `cursor-help` is the standard cue.
    !clickable && "cursor-help",
  );

  // Two render paths because base UI's Tooltip merges its props
  // into a single `render` element — splitting span vs button
  // lets us pin the right semantics without a runtime cast.
  const element = renderAsButton ? (
    // A plain Button draws no box of its own and already carries the shared
    // coarse-pointer touch reach (`TOUCH_TARGET_CLASS`): the pill inside it
    // keeps its height from the chip scale, and the button adds only the focus
    // ring, 24px coarse-pointer line clearance and line bound.
    <Button
      aria-label={ariaLabel}
      className={buttonClass}
      data-chip-kind="reference"
      data-chip-scale={size}
      data-chip-wrap={wrapsInText ? "true" : undefined}
      onClick={onActivate}
      variant="plain"
      {...dataAttrs}
    >
      <span
        className={sharedClass}
        data-slot="inline-pill-surface"
        style={style}
      >
        {body}
      </span>
    </Button>
  ) : (
    <span
      aria-label={ariaLabel}
      className={sharedClass}
      data-chip-kind="reference"
      data-chip-scale={size}
      data-chip-wrap={wrapsInText ? "true" : undefined}
      role="group"
      style={style}
      {...dataAttrs}
    >
      {body}
    </span>
  );

  if (!hasHint) {
    return element;
  }

  return <Tooltip content={hint} render={element} />;
};
