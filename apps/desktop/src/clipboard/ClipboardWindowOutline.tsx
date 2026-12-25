import type { ComponentProps } from "react";

import { EllipsisVerticalIcon, XIcon } from "@stll/ui/icons";
import { fadeScrollEdges } from "@stll/ui/scroll-edge-fade";
import { Skeleton } from "@stll/ui/skeleton";
import { StellaMark } from "@stll/ui/stella-mark";
import { cn } from "@stll/ui/utils";

import {
  CLIPBOARD_CARD_CLASS,
  CLIPBOARD_CARD_STRIDE,
  CLIPBOARD_CONTROLS_CLASS,
  CLIPBOARD_FRAME_CLASS,
  CLIPBOARD_RAIL_CLASS,
  CLIPBOARD_SEARCH_CLASS,
  CLIPBOARD_STAGE_CLASS,
  CLIPBOARD_TOOLBAR_BUTTON_CLASS,
} from "./clipboard-layout";

const GLYPH_CLASS = "grid place-items-center";
/** The shared button draws its glyph a little lighter than its text. */
const BUTTON_GLYPH_CLASS = "size-4 opacity-80";

/** The widest screen the outline fills: 8K without scaling. */
const WIDEST_SCREEN = 7680;

const OUTLINE_CARDS = Array.from(
  { length: Math.ceil(WIDEST_SCREEN / CLIPBOARD_CARD_STRIDE) },
  (_, index) => `card-${index}`,
);

/**
 * The first frame of the Clips window, while its code and its texts load: the
 * toolbar and the cards at the places they are about to take. Every window
 * loads this module, so it stays light and has no texts.
 */
export const ClipboardWindowOutline = () => (
  <div
    aria-hidden="true"
    className={CLIPBOARD_FRAME_CLASS}
    data-clipboard-outline=""
  >
    <div className={CLIPBOARD_STAGE_CLASS}>
      <ClipboardRailOutline />
    </div>
    <div className={CLIPBOARD_CONTROLS_CLASS}>
      <span className={cn(GLYPH_CLASS, "size-11")}>
        <StellaMark className="size-5" />
      </span>
      <div className={CLIPBOARD_SEARCH_CLASS} />
      <span />
      <span className={cn(GLYPH_CLASS, CLIPBOARD_TOOLBAR_BUTTON_CLASS)}>
        <EllipsisVerticalIcon className={BUTTON_GLYPH_CLASS} />
      </span>
      <span className={cn(GLYPH_CLASS, CLIPBOARD_TOOLBAR_BUTTON_CLASS)}>
        <XIcon className={BUTTON_GLYPH_CLASS} />
      </span>
    </div>
  </div>
);

/** Placeholder cards at the places the clips are about to take. */
export const ClipboardRailOutline = (
  props: Omit<ComponentProps<"div">, "children" | "className" | "ref">,
) => (
  <div
    {...props}
    className={cn(CLIPBOARD_RAIL_CLASS, "overflow-hidden")}
    ref={fadeScrollEdges}
  >
    {OUTLINE_CARDS.map((key) => (
      <Skeleton
        aria-hidden="true"
        className={cn(CLIPBOARD_CARD_CLASS, "motion-reduce:animate-none")}
        key={key}
      />
    ))}
  </div>
);
