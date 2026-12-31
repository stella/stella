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
  CHIP_LINE_CLEARANCE_CLASS,
  CHIP_PILL_CLASS,
  CHIP_PILL_MAX_WIDTH_CLASS,
  CHIP_SKILL_MAX_WIDTH_CLASS,
  CHIP_TOUCH_TARGET_CLASS,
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

type InlinePillProps = {
  tone?: InlinePillTone;
  size?: ChipScale;
  leadingIcon?: ReactNode;
  tooltip?: ReactNode;
  renderPreview?: ((trigger: ReactElement) => ReactElement) | undefined;
  /**
   * Clamp the pill to its scale's line bound (14rem in a row, 16em in
   * running text) or its line, whichever is narrower, and ellipsis the
   * label inside. Mention chips set this; anonymized values do not.
   */
  truncate?: boolean;
  /** Whose name a truncating pill holds: a skill's gets a longer bound. */
  labelKind?: "reference" | "skill" | undefined;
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
  accent: "hover:bg-muted-subtle",
  info: "hover:bg-info/20",
  success: "hover:bg-success/20",
};

// Text-scale pills align to the surrounding text baseline (driven by the
// zero-width `::before` strut for single-line pills and the text's first line
// for wrapping pills); row-scale pills centre vertically inside control rows.
const BASE = "inline-flex items-center";

const labelMaxWidthClass = (
  size: ChipScale,
  labelKind: InlinePillProps["labelKind"],
) =>
  labelKind === "skill" && size === "text"
    ? CHIP_SKILL_MAX_WIDTH_CLASS.text
    : CHIP_PILL_MAX_WIDTH_CLASS[size];

export const InlinePill = ({
  tone = "accent",
  size = "text",
  leadingIcon,
  tooltip,
  renderPreview,
  truncate = false,
  labelKind,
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
  const hint = tooltip === false || tooltip === "" ? title : (tooltip ?? title);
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
        <TruncatedText hint={!hasHint && !renderPreview}>
          {children}
        </TruncatedText>
      ) : (
        <span>{children}</span>
      )}
    </>
  );

  const maxWidthClass = labelMaxWidthClass(size, labelKind);
  const sharedClass = cn(
    BASE,
    alignClass,
    TONE_BASE[tone],
    wrapsInText ? CHIP_WRAP_HEIGHT_CLASS : CHIP_PILL_CLASS[size],
    // The line bound keeps a long label inside a narrow composer or bubble;
    // the 1ch it leaves free holds the space and caret after the chip, which
    // would otherwise wrap onto a line of their own.
    truncate && !renderAsButton && maxWidthClass,
    renderAsButton && "max-w-full",
    href === undefined && renderAsButton && TONE_INTERACTIVE[tone],
    href !== undefined &&
      "group-hover/chip:bg-foreground/14 group-active/chip:bg-foreground/22 dark:group-hover/chip:bg-foreground/20 dark:group-active/chip:bg-foreground/28",
    className,
  );

  // Local binding keeps `CHIP_LINE_CLEARANCE_CLASS` as the single owner while
  // staying readable to design-system lint on `@stll/ui/button`.
  const controlClass = cn(
    "inline-flex max-w-full min-w-0",
    alignClass,
    CHIP_LINE_CLEARANCE_CLASS,
    truncate && maxWidthClass,
    // Annotation-only pills (no click handler) signal "this is
    // informational, hover to see more" rather than "click to
    // activate". `cursor-help` is the standard cue.
    !clickable && "cursor-help",
  );
  const chipAttrs = {
    "data-chip-kind": "reference",
    "data-chip-scale": size,
    "data-chip-wrap": wrapsInText ? "true" : undefined,
    ...dataAttrs,
  };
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
          CHIP_TOUCH_TARGET_CLASS,
          "group/chip focus-visible:ring-ring cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset",
        )}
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
        {...chipAttrs}
      >
        {surface}
      </a>
    );
  } else if (renderAsButton) {
    element = (
      <Button
        aria-label={ariaLabel}
        className={controlClass}
        onClick={onActivate}
        variant="plain"
        {...chipAttrs}
      >
        {surface}
      </Button>
    );
  } else {
    element = (
      <span
        aria-label={ariaLabel}
        className={sharedClass}
        role="group"
        style={style}
        {...chipAttrs}
      >
        {body}
      </span>
    );
  }

  if (renderPreview) {
    return renderPreview(element);
  }
  if (!hasHint) {
    return element;
  }

  return <Tooltip content={hint} render={element} />;
};
