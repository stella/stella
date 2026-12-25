import type { ComponentProps } from "react";

import { cn } from "../lib/utils";

/**
 * Every heading's look, by what it does on the screen. One light line leads:
 * `display` on a screen that opens or closes a flow, `title` on every other.
 * The rest only name things, so they stay small.
 */
export const HEADING_VARIANT_CLASS_NAMES = {
  display: "text-3xl font-light tracking-tight",
  title: "text-2xl font-light tracking-tight",
  /** A group of content inside a screen. */
  section: "text-base font-medium",
  /** A card, a row group, or a page's name in its top bar. */
  label: "text-sm font-medium",
  /** The quietest name: a group in a menu or a dense panel. */
  note: "text-xs font-medium",
} as const;

export type HeadingVariant = keyof typeof HEADING_VARIANT_CLASS_NAMES;

const TONE_CLASS_NAMES = {
  default: "text-foreground",
  muted: "text-muted-foreground",
} as const;

type HeadingProps = ComponentProps<"h2"> & {
  /** The place in the page's outline; it does not set the size. */
  level: 1 | 2 | 3 | 4 | 5 | 6;
  tone?: keyof typeof TONE_CLASS_NAMES;
  variant: HeadingVariant;
};

/** A heading in one of the design system's styles. `className` places it. */
export const Heading = ({
  className,
  level,
  tone = "default",
  variant,
  ...props
}: HeadingProps) => {
  const Tag = `h${level}` as const;
  return (
    <Tag
      className={cn(
        // A heading takes focus only when a page moves it there.
        "text-balance outline-none",
        HEADING_VARIANT_CLASS_NAMES[variant],
        TONE_CLASS_NAMES[tone],
        className,
      )}
      data-slot="heading"
      data-variant={variant}
      {...props}
    />
  );
};
