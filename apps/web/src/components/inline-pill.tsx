import type {
  HTMLAttributes,
  MouseEventHandler,
  ReactElement,
  ReactNode,
} from "react";

import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CHIP_HEIGHT_CLASS,
  CHIP_LINE_CLEARANCE_CLASS,
  CHIP_TOUCH_TARGET_CLASS,
} from "@/components/chip-scale";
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
 *  - `size` picks the typography mode. `"chip"` is the badge look
 *    used by mention references (`text-xs font-medium`); `"inherit"`
 *    keeps the surrounding paragraph's font so the pill reads as
 *    inline prose rather than a UI control.
 *
 * An href supplies a native link, including the browser’s modified clicks.
 * Otherwise `onActivate` toggles the rendered element: present → focusable
 * `<button type="button">`, absent → `<span>`. `tooltip` wires the
 * shared `<Tooltip>` so hover, focus, and long-press all surface
 * the same content.
 *
 * Not for: external HTTP links (those stay as underlined inline
 * text, no box) or the source-chip tray above message bodies
 * (different shell shape and lives outside the prose flow).
 */
type InlinePillTone = "accent" | "info" | "success";
type InlinePillSize = "chip" | "inherit";

type InlinePillProps = {
  tone?: InlinePillTone;
  size?: InlinePillSize;
  leadingIcon?: ReactNode;
  tooltip?: ReactNode;
  /**
   * Clamp the pill to 14rem or its line, whichever is narrower, and
   * ellipsis the label inside. The mention chips set this; anonymized
   * values do not (their text is the actual prose word being annotated).
   */
  truncate?: boolean;
  href?: string | null | undefined;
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

// A chip takes its height from the chip scale it shares with every
// attachment chip; an inherit pill follows the line it sits in. The touch
// target belongs to the button around a pill that has one, never to the
// painted surface, so a pill stays its drawn size under a finger.
const SIZE: Record<InlinePillSize, string> = {
  chip: cn("text-xs font-medium", CHIP_HEIGHT_CLASS),
  inherit: "font-[inherit] text-[inherit] leading-[inherit] py-0.5",
};

const BASE = "inline-flex items-center gap-0.5 align-middle rounded-sm px-1";

export const InlinePill = ({
  tone = "accent",
  size = "chip",
  leadingIcon,
  tooltip,
  truncate = false,
  href,
  onActivate,
  ariaLabel,
  className,
  children,
  style,
  title,
  ...dataAttrs
}: InlinePillProps): ReactElement => {
  const clickable = href !== undefined || onActivate !== undefined;
  const hint =
    tooltip === undefined ||
    tooltip === null ||
    tooltip === "" ||
    tooltip === false
      ? title
      : tooltip;
  const hasHint = hint !== undefined && hint !== "";
  const chipKind = size === "chip" ? "reference" : undefined;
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
    TONE_BASE[tone],
    SIZE[size],
    // The line bound keeps a long label inside a narrow composer or bubble;
    // the 1ch it leaves free holds the space and caret after the chip, which
    // would otherwise wrap onto a line of their own.
    truncate && !renderAsButton && "max-w-[min(14rem,calc(100%-1ch))]",
    renderAsButton && "max-w-full",
    href === undefined && renderAsButton && TONE_INTERACTIVE[tone],
    href !== undefined &&
      "group-hover/chip:bg-foreground/14 group-active/chip:bg-foreground/22 dark:group-hover/chip:bg-foreground/20 dark:group-active/chip:bg-foreground/28",
    className,
  );

  const controlClass = cn(
    "inline-flex max-w-full min-w-0",
    size === "inherit" ? "align-baseline" : "align-middle",
    size === "chip" && cn(CHIP_TOUCH_TARGET_CLASS, CHIP_LINE_CLEARANCE_CLASS),
    truncate && "max-w-[min(14rem,calc(100%-1ch))]",
    // Annotation-only pills (no click handler) signal "this is
    // informational, hover to see more" rather than "click to
    // activate". `cursor-help` is the standard cue.
    !clickable && "cursor-help",
  );
  const surface = (
    <span className={sharedClass} data-slot="inline-pill-surface" style={style}>
      {body}
    </span>
  );

  let element: ReactElement;
  if (href !== undefined) {
    element = (
      <a
        aria-label={ariaLabel}
        className={cn(
          controlClass,
          "group/chip focus-visible:ring-ring cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset",
        )}
        data-chip-kind={chipKind}
        href={sanitizeHref(href)}
        aria-disabled={href === null || undefined}
        tabIndex={href === null ? -1 : undefined}
        onClick={(event) => {
          if (href === null) {
            event.preventDefault();
            return;
          }
          if (
            onActivate &&
            !event.defaultPrevented &&
            isPlainPrimaryClick(event)
          ) {
            event.preventDefault();
            onActivate(event);
          }
        }}
        {...dataAttrs}
      >
        {surface}
      </a>
    );
  } else if (renderAsButton) {
    element = (
      <Button
        aria-label={ariaLabel}
        className={controlClass}
        data-chip-kind={chipKind}
        onClick={onActivate}
        variant="plain"
        {...dataAttrs}
      >
        {surface}
      </Button>
    );
  } else {
    element = (
      <span
        aria-label={ariaLabel}
        className={sharedClass}
        data-chip-kind={chipKind}
        role="group"
        style={style}
        {...dataAttrs}
      >
        {body}
      </span>
    );
  }
  if (!hasHint) {
    return element;
  }

  return <Tooltip content={hint} render={element} />;
};
