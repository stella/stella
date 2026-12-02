import type { ReactNode } from "react";

import { panic } from "better-result";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CHIP_GAP_CLASS,
  CHIP_HEIGHT_CLASS,
  CHIP_ICON_CLASS,
  CHIP_TOUCH_TARGET_CLASS,
} from "@/components/chip-scale";

export type AttachmentChipKind = "command" | "file" | "image" | "pasted_text";

export type AttachmentChipAction = {
  type: "expand" | "remove";
  label: string;
  icon: (props: { className: string }) => ReactNode;
  onClick: () => void;
  /** A disclosure action names the region it shows and whether it is open. */
  disclosure?: { controls: string; expanded: boolean } | undefined;
};

/** What activating the chip's title does: nothing, open a link, or act. */
export type AttachmentChipOpen =
  | { type: "none" }
  | { type: "link"; href: string }
  | { type: "action"; onClick: () => void };

type AttachmentChipProps = {
  kind: AttachmentChipKind;
  icon: (props: { className: string }) => ReactNode;
  title: string;
  open?: AttachmentChipOpen | undefined;
  actions?: readonly AttachmentChipAction[] | undefined;
  /**
   * What the chip says of its file beside the title, such as that part of
   * it was not scanned (`UnscannedContentMark`); drawn at the chip's scale.
   */
  notice?: ReactNode;
};

// A Button's className is read where it is written, so the chip scale's
// touch target is spelled out here; chip-scale.dom.test.tsx holds every
// control in a chip to CHIP_TOUCH_TARGET_CLASS, so the two cannot drift.
const TITLE_LABEL_CLASS = "block max-w-40 min-w-0";

const OPEN_NONE: AttachmentChipOpen = { type: "none" };
const NO_ACTIONS: readonly AttachmentChipAction[] = [];

// The title is the tooltip's trigger: Base UI keeps the element's own
// children, so the label sits inside the button or link it names. A plain
// Button draws no box, so the title keeps the chip scale's height.
const titleElement = (open: AttachmentChipOpen, title: string) => {
  const label = (
    <TruncatedText hint={false} render={<bdi />}>
      {title}
    </TruncatedText>
  );
  switch (open.type) {
    case "none":
      return (
        <Button
          className="relative min-w-4 cursor-default pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-6 pointer-coarse:after:min-w-6 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2"
          dir="auto"
          variant="plain"
        >
          <span className={TITLE_LABEL_CLASS}>{label}</span>
        </Button>
      );
    case "link":
      return (
        <a
          className={cn(
            "focus-visible:outline-ring max-w-40 min-w-4 rounded-sm text-start hover:underline focus-visible:outline-2",
            CHIP_TOUCH_TARGET_CLASS,
          )}
          dir="auto"
          href={sanitizeHref(open.href)}
          rel="noreferrer"
          target="_blank"
        >
          {label}
        </a>
      );
    case "action":
      return (
        <Button
          className="relative min-w-4 pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-6 pointer-coarse:after:min-w-6 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2"
          dir="auto"
          onClick={open.onClick}
          variant="plain"
        >
          <span className={cn(TITLE_LABEL_CLASS, "hover:underline")}>
            {label}
          </span>
        </Button>
      );
    default:
      open satisfies never;
      return panic(`Unhandled attachment chip open: ${String(open)}`);
  }
};

/**
 * The shell of every attachment in a composer or a sent message. It owns the
 * size from the chip scale; a kind supplies only its icon, title and actions,
 * so no kind can draw a larger chip than another.
 */
export const AttachmentChip = ({
  kind,
  icon,
  title,
  open = OPEN_NONE,
  actions = NO_ACTIONS,
  notice,
}: AttachmentChipProps) => (
  <span
    className={cn(
      "bg-muted/50 inline-flex w-fit max-w-full items-center rounded-md border px-1.5 align-middle text-xs",
      CHIP_GAP_CLASS,
      CHIP_HEIGHT_CLASS,
    )}
    data-chip-kind={kind}
  >
    {icon({ className: cn(CHIP_ICON_CLASS, "text-muted-foreground") })}
    <Tooltip>
      <TooltipTrigger render={titleElement(open, title)} />
      <TooltipPopup>
        <bdi>{title}</bdi>
      </TooltipPopup>
    </Tooltip>
    {notice}
    {actions.map((action) => (
      <Tooltip key={action.type}>
        <TooltipTrigger
          render={
            // An action fits within the chip's height; the hover fill sits
            // on the glyph's own square. Under a coarse pointer a centred
            // pseudo-element is its touch target, so the chip keeps its size.
            <Button
              aria-controls={action.disclosure?.controls}
              aria-expanded={action.disclosure?.expanded}
              aria-label={action.label}
              className="relative inline-flex size-4 shrink-0 items-center justify-center pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-6 pointer-coarse:after:min-w-6 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2"
              onClick={action.onClick}
              title={action.label}
              variant="plain"
            />
          }
        >
          <span className="hover:bg-accent inline-flex size-4 items-center justify-center rounded-sm">
            {action.icon({ className: "size-3" })}
          </span>
        </TooltipTrigger>
        <TooltipPopup>{action.label}</TooltipPopup>
      </Tooltip>
    ))}
  </span>
);
