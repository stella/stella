import type { ComponentProps, ReactNode } from "react";

import { panic } from "better-result";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CHIP_ATTACHMENT_ACTION_CLASS,
  CHIP_ATTACHMENT_CLASS,
  CHIP_ATTACHMENT_TITLE_MAX_WIDTH_CLASS,
  CHIP_ICON_CLASS,
  CHIP_LINE_CLEARANCE_CLASS,
  CHIP_TOUCH_TARGET_CLASS,
} from "@/components/chip-scale";
import type { ChipScale } from "@/components/chip-scale";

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
  /**
   * `"row"` (default) for attachment trays and sent-message rows; `"text"`
   * when inserted inside a composer's text line beside reference pills.
   */
  size?: ChipScale | undefined;
};

// Every Button draws the shared coarse-pointer touch reach itself; a link
// title takes it from CHIP_TOUCH_TARGET_CLASS.
const OPEN_NONE: AttachmentChipOpen = { type: "none" };
const NO_ACTIONS: readonly AttachmentChipAction[] = [];

type StoredFileLinkProps = Omit<
  ComponentProps<"a">,
  "href" | "rel" | "target"
> & {
  open: Extract<AttachmentChipOpen, { type: "link" }>;
};

/**
 * The anchor that opens a stored chat file in a new tab, for a chip's title
 * and a thumbnail card alike: a file, not an external web link.
 */
export const StoredFileLink = ({
  children,
  open,
  ...props
}: StoredFileLinkProps) => (
  <a {...props} href={sanitizeHref(open.href)} rel="noreferrer" target="_blank">
    {children}
  </a>
);

// The title is the tooltip's trigger: Base UI keeps the element's own
// children, so the label sits inside the button or link it names. A plain
// Button draws no box, so the title keeps the chip scale's height.
const titleElement = (
  open: AttachmentChipOpen,
  title: string,
  size: ChipScale,
) => {
  const titleLabelClass = cn(
    "block min-w-0",
    CHIP_ATTACHMENT_TITLE_MAX_WIDTH_CLASS[size],
  );
  const label = (
    <TruncatedText hint={false} render={<bdi />}>
      {title}
    </TruncatedText>
  );
  switch (open.type) {
    case "none":
      return (
        <Button
          className="relative min-w-4 cursor-default"
          dir="auto"
          variant="plain"
        >
          <span className={titleLabelClass}>{label}</span>
        </Button>
      );
    case "link":
      return (
        <StoredFileLink
          className={cn(
            "focus-visible:outline-ring min-w-4 rounded-sm text-start hover:underline focus-visible:outline-2",
            CHIP_ATTACHMENT_TITLE_MAX_WIDTH_CLASS[size],
            CHIP_TOUCH_TARGET_CLASS,
          )}
          dir="auto"
          open={open}
        >
          {label}
        </StoredFileLink>
      );
    case "action":
      return (
        <Button
          className="relative min-w-4"
          dir="auto"
          onClick={open.onClick}
          variant="plain"
        >
          <span className={cn(titleLabelClass, "hover:underline")}>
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
  size = "row",
}: AttachmentChipProps) => (
  <span
    className={cn(
      "bg-muted-subtle inline-flex w-fit max-w-full items-center border",
      size === "text" ? "align-baseline" : "align-middle",
      CHIP_ATTACHMENT_CLASS[size],
      size === "text" && CHIP_LINE_CLEARANCE_CLASS,
    )}
    data-chip-kind={kind}
    data-chip-scale={size}
  >
    {icon({ className: cn(CHIP_ICON_CLASS[size], "text-muted-foreground") })}
    <Tooltip>
      <TooltipTrigger render={titleElement(open, title, size)} />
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
              className={cn(
                "relative inline-flex items-center justify-center",
                CHIP_ATTACHMENT_ACTION_CLASS[size],
              )}
              onClick={action.onClick}
              title={action.label}
              variant="plain"
            />
          }
        >
          <span
            className={cn(
              "hover:bg-accent inline-flex items-center justify-center rounded-sm",
              CHIP_ATTACHMENT_ACTION_CLASS[size],
            )}
          >
            {action.icon({ className: CHIP_ICON_CLASS[size] })}
          </span>
        </TooltipTrigger>
        <TooltipPopup>{action.label}</TooltipPopup>
      </Tooltip>
    ))}
  </span>
);
