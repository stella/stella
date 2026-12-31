import type * as React from "react";

import { cn } from "../lib/utils";
import { cva } from "../lib/variants";
import type { VariantProps } from "../lib/variants";

/** Preserve source word breaks while allowing oversized tokens to fit narrow panes. */
export const LEGAL_TEXT_CLASS_NAME = "hyphens-manual wrap-anywhere";

const proseVariants = cva("max-w-[80ch] leading-relaxed", {
  defaultVariants: { size: "default", tone: "default" },
  variants: {
    size: {
      default: "",
      /** Supporting copy under a heading or inside a card. */
      sm: "text-sm leading-6 text-pretty",
      /** A page lede: small on phones, body size from `sm` up. */
      lede: "text-sm leading-6 text-pretty sm:text-base",
    },
    tone: {
      default: "",
      /** Secondary narrative that sits beside a primary line. */
      muted: "text-muted-foreground",
    },
  },
});

/** A readable measure for narrative copy; task-shaped text should not use it. */
export const Prose = ({
  className,
  size,
  tone,
  ...props
}: React.ComponentProps<"p"> & VariantProps<typeof proseVariants>) => (
  <p className={cn(proseVariants({ size, tone }), className)} {...props} />
);

const quoteVariants = cva("border-border border-s ps-3", {
  variants: {
    variant: {
      citation: cn(
        LEGAL_TEXT_CLASS_NAME,
        "text-foreground-strong-muted border-border-subtle m-0 ps-2 text-xs leading-snug",
      ),
      answer: "text-foreground-strong-muted italic [&>p]:my-1.5",
      annotation: "text-foreground ps-2 wrap-break-word",
      passage: "py-0.5 font-serif text-base leading-relaxed",
      excerpt: "text-muted-foreground ps-2 text-xs italic",
      history:
        "text-muted-foreground ps-2 text-xs leading-relaxed whitespace-pre-wrap",
      evidence: "text-pretty italic",
      finding: "text-muted-foreground text-xs text-pretty italic",
      confirmation: "text-sm whitespace-pre-wrap",
      review: "ps-4 leading-relaxed whitespace-pre-wrap",
    },
  },
});

/** A quoted passage, including a quotation that links back to its source. */
export const Quote = ({
  className,
  variant,
  style,
  ...props
}: React.ComponentProps<"blockquote"> & VariantProps<typeof quoteVariants>) => (
  <blockquote
    className={cn(quoteVariants({ variant }), className)}
    style={
      variant === "citation"
        ? { fontFamily: "var(--reader-body-font)", ...style }
        : style
    }
    {...props}
  />
);
