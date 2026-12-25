import type { ComponentProps } from "react";

import { cn } from "../lib/utils";

/**
 * One mark for words in running text: a search or find hit, a reader's own
 * highlight, a verdict under a claim. Every surface that points at words
 * draws them this way, so a found word, a note and a finding differ only in
 * hue and line, never in shape.
 *
 * Marks stay inline with no padding or rounding: a mark over several lines or
 * inline runs is several boxes, and only a flat, cloned background reads as
 * one continuous mark. The hue travels as the `--text-mark` custom property,
 * so each variant and state is spelled once and every tone reuses it.
 */

export const TextMark = ({
  variant,
  tone,
  state,
  weight,
  className,
  ...props
}: TextMarkProps) => (
  <mark
    className={cn(textMarkClass({ variant, tone, state, weight }), className)}
    data-slot="text-mark"
    {...props}
  />
);

/**
 * `fill` is a wash over the words; `tint` a lighter one, for words that carry
 * something beside them (a comment) rather than a reader's own highlight. The
 * rest draw a line under or through the words.
 */
export type TextMarkVariant =
  "fill" | "tint" | "underline" | "dotted" | "wavy" | "strike";

export type TextMarkTone =
  | "warning"
  | "success"
  | "destructive"
  | "muted"
  | "option-yellow"
  | "option-teal"
  | "option-sky"
  | "option-violet"
  | "option-fuchsia"
  | "option-purple";

/**
 * `matched` is a mark picked out by a filter or the pointer: a line mark
 * gains a faint wash of its hue and a tint deepens. A fill mark is already a
 * full wash, so it looks the same at rest and matched. `active` is the one
 * mark being pointed at (the current find hit, the selected claim or
 * comment): a stronger wash of the same hue and a ring of it.
 */
export type TextMarkState = "rest" | "matched" | "active";

/** Search hits read a touch heavier than the words around them. */
export type TextMarkWeight = "inherit" | "medium";

export type TextMarkOptions = {
  variant: TextMarkVariant;
  tone: TextMarkTone;
  state?: TextMarkState | undefined;
  weight?: TextMarkWeight | undefined;
};

type TextMarkProps = ComponentProps<"mark"> & TextMarkOptions;

/** The CSS value of each tone's hue. */
export const TEXT_MARK_TONE_COLOR = {
  warning: "var(--warning)",
  success: "var(--success)",
  destructive: "var(--destructive)",
  muted: "var(--muted-foreground)",
  "option-yellow": "var(--option-yellow)",
  "option-teal": "var(--option-teal)",
  "option-sky": "var(--option-sky)",
  "option-violet": "var(--option-violet)",
  "option-fuchsia": "var(--option-fuchsia)",
  "option-purple": "var(--option-purple)",
} as const satisfies Record<TextMarkTone, string>;

export const COMMENT_MARK = {
  variant: "dotted",
  tone: "option-sky",
} as const satisfies TextMarkOptions;

/** How a found word is marked everywhere: readers, snippets, PDFs, tables. */
export const SEARCH_HIT_MARK = {
  variant: "fill",
  tone: "warning",
  weight: "medium",
} as const satisfies TextMarkOptions;

/** The classes of one mark, for markup that is not a `<TextMark>` (a claim
 *  button, a PDF text-layer box, an element a DOM walker creates). */
export const textMarkClass = ({
  variant,
  tone,
  state = "rest",
  weight = "inherit",
}: TextMarkOptions): string =>
  [
    TEXT_MARK_BASE_CLASS,
    VARIANT_CLASS[variant],
    TONE_CLASS[tone],
    WASH_CLASS[VARIANT_LAYER[variant]][state],
    WEIGHT_CLASS[weight],
  ]
    .filter((part) => part !== "")
    .join(" ");

/**
 * The classes of one mark drawn as an empty box over painted text (a PDF
 * page's canvas), where no text decoration can reach the words: a line
 * variant becomes the box's bottom edge (wavy reads as dashed) or, for a
 * strike, a rule through its middle; hue, wash and ring are the text mark's.
 */
export const textMarkBoxClass = ({
  variant,
  tone,
  state = "rest",
}: Omit<TextMarkOptions, "weight">): string =>
  [
    BOX_LINE_CLASS[variant],
    TONE_CLASS[tone],
    WASH_CLASS[VARIANT_LAYER[variant]][state],
  ]
    .filter((part) => part !== "")
    .join(" ");

/**
 * The search-hit mark reached through a descendant selector, for markup that
 * arrives already highlighted (the search endpoints' `<mark>` snippets).
 * Spelled out because Tailwind emits only the classes it can read in the
 * source; `text-mark.test.ts` holds it to `textMarkClass(SEARCH_HIT_MARK)`.
 */
export const SEARCH_HIT_DESCENDANT_MARK_CLASS =
  "[&_mark]:box-decoration-clone [&_mark]:text-foreground [&_mark]:[--text-mark:var(--warning)] [&_mark]:bg-(--text-mark)/30 [&_mark]:dark:bg-(--text-mark)/20 [&_mark]:font-medium";

type TextMarkHighlightRuleOptions = {
  /** The registered `CSS.highlights` name. */
  name: string;
  /** Defaults to a fill, the find mark. */
  variant?: TextMarkVariant | undefined;
  tone: TextMarkTone;
  state: TextMarkState;
};

/**
 * A mark for the CSS Custom Highlight API, for text a surface marks as ranges
 * rather than elements (a find over a reader, verdicts over painted document
 * pages). `::highlight()` takes colours and text decorations but no classes,
 * custom properties, offsets or rings, so the rule restates the variant's
 * line and the state's wash; the active range is told apart by its stronger
 * wash alone.
 */
export const textMarkHighlightRule = ({
  name,
  variant = "fill",
  tone,
  state,
}: TextMarkHighlightRuleOptions): string => {
  const color = TEXT_MARK_TONE_COLOR[tone];
  const { light, dark } = HIGHLIGHT_WASH_PERCENT[VARIANT_LAYER[variant]][state];
  const wash = (percent: number) =>
    percent === 0
      ? "transparent"
      : `color-mix(in oklab, ${color} ${String(percent)}%, transparent)`;
  const line = HIGHLIGHT_LINE[variant];
  const decoration =
    line === null
      ? ""
      : ` text-decoration-line: ${line.line}; text-decoration-style: ${line.style}; text-decoration-color: ${color}; text-decoration-thickness: 2px;`;
  return [
    `::highlight(${name}) { background-color: ${wash(light)}; color: inherit;${decoration} }`,
    `.dark ::highlight(${name}) { background-color: ${wash(dark)}; }`,
  ].join("\n");
};

const TEXT_MARK_BASE_CLASS = "box-decoration-clone";

const LINE_CLASS =
  "text-inherit underline decoration-2 underline-offset-3 decoration-[color:var(--text-mark)]";

const VARIANT_CLASS = {
  fill: "text-foreground",
  tint: "text-inherit",
  underline: LINE_CLASS,
  dotted: `${LINE_CLASS} decoration-dotted`,
  wavy: `${LINE_CLASS} decoration-wavy`,
  strike:
    "text-inherit line-through decoration-2 decoration-[color:var(--text-mark)]",
} as const satisfies Record<TextMarkVariant, string>;

const BOX_LINE_CLASS = {
  fill: "",
  tint: "",
  underline: "border-b-2 border-(--text-mark)",
  dotted: "border-b-2 border-dotted border-(--text-mark)",
  wavy: "border-b-2 border-dashed border-(--text-mark)",
  strike:
    "bg-[linear-gradient(transparent_calc(50%-1px),var(--text-mark)_calc(50%-1px),var(--text-mark)_calc(50%+1px),transparent_calc(50%+1px))]",
} as const satisfies Record<TextMarkVariant, string>;

// Literal per tone rather than built from `TEXT_MARK_TONE_COLOR`: Tailwind
// only generates classes it can read in the source.
const TONE_CLASS = {
  warning: "[--text-mark:var(--warning)]",
  success: "[--text-mark:var(--success)]",
  destructive: "[--text-mark:var(--destructive)]",
  muted: "[--text-mark:var(--muted-foreground)]",
  "option-yellow": "[--text-mark:var(--option-yellow)]",
  "option-teal": "[--text-mark:var(--option-teal)]",
  "option-sky": "[--text-mark:var(--option-sky)]",
  "option-violet": "[--text-mark:var(--option-violet)]",
  "option-fuchsia": "[--text-mark:var(--option-fuchsia)]",
  "option-purple": "[--text-mark:var(--option-purple)]",
} as const satisfies Record<TextMarkTone, string>;

/** Which wash each variant takes: a fill's, a tint's or a line's. */
const VARIANT_LAYER = {
  fill: "fill",
  tint: "tint",
  underline: "line",
  dotted: "line",
  wavy: "line",
  strike: "line",
} as const satisfies Record<TextMarkVariant, string>;

type TextMarkLayer = (typeof VARIANT_LAYER)[TextMarkVariant];

const WASH_CLASS = {
  fill: {
    rest: "bg-(--text-mark)/30 dark:bg-(--text-mark)/20",
    matched: "bg-(--text-mark)/30 dark:bg-(--text-mark)/20",
    active:
      "bg-(--text-mark)/45 dark:bg-(--text-mark)/35 ring-1 ring-(--text-mark)",
  },
  tint: {
    rest: "bg-(--text-mark)/15",
    matched: "bg-(--text-mark)/25",
    active:
      "bg-(--text-mark)/35 dark:bg-(--text-mark)/30 ring-1 ring-(--text-mark)",
  },
  line: {
    rest: "bg-transparent",
    matched: "bg-(--text-mark)/15",
    active:
      "bg-(--text-mark)/30 dark:bg-(--text-mark)/20 ring-1 ring-(--text-mark)",
  },
} as const satisfies Record<TextMarkLayer, Record<TextMarkState, string>>;

/** Each layer's wash in percent of the hue, as `WASH_CLASS` spells it, for
 *  the highlight rule. */
const HIGHLIGHT_WASH_PERCENT = {
  fill: {
    rest: { light: 30, dark: 20 },
    matched: { light: 30, dark: 20 },
    active: { light: 45, dark: 35 },
  },
  tint: {
    rest: { light: 15, dark: 15 },
    matched: { light: 25, dark: 25 },
    active: { light: 35, dark: 30 },
  },
  line: {
    rest: { light: 0, dark: 0 },
    matched: { light: 15, dark: 15 },
    active: { light: 30, dark: 20 },
  },
} as const satisfies Record<
  TextMarkLayer,
  Record<TextMarkState, { light: number; dark: number }>
>;

/** Each variant's line, as `VARIANT_CLASS` draws it; a wash has none. */
const HIGHLIGHT_LINE = {
  fill: null,
  tint: null,
  underline: { line: "underline", style: "solid" },
  dotted: { line: "underline", style: "dotted" },
  wavy: { line: "underline", style: "wavy" },
  strike: { line: "line-through", style: "solid" },
} as const satisfies Record<
  TextMarkVariant,
  { line: "underline" | "line-through"; style: string } | null
>;

const WEIGHT_CLASS = {
  inherit: "",
  medium: "font-medium",
} as const satisfies Record<TextMarkWeight, string>;
