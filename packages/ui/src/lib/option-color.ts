import type { CSSProperties } from "react";

/**
 * The kit's colour token for user-chosen option colours.
 *
 * A token is either a colour name, which resolves to the theme's `--option-*`
 * custom properties, or a six-character hex string picked before the palette,
 * which
 * resolves to a `color-mix` against the current background and foreground. The
 * indirection is what keeps a stored colour theme-aware: nothing persists a
 * literal colour the palette cannot re-tint.
 *
 * This lives in the kit rather than beside a data model because the resolver is
 * pure presentation: it maps a token to CSS, and knows nothing about what the
 * token was chosen for.
 */

/** Named preset or arbitrary 6-character hex colour (e.g. "FF0000"). */
export type OptionColor =
  | "red"
  | "orange"
  | "amber"
  | "yellow"
  | "lime"
  | "green"
  | "emerald"
  | "teal"
  | "cyan"
  | "sky"
  | "blue"
  | "indigo"
  | "violet"
  | "purple"
  | "fuchsia"
  | "gray"
  | (string & Record<never, never>);

export type ColorVariants = {
  background: string;
  foreground: string;
  color: string;
};

/** Named preset colors with CSS variable references. */
const NAMED_COLORS = Object.freeze([
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "gray",
] as const);

type NamedColor = (typeof NAMED_COLORS)[number];

const optionVar = (name: NamedColor | "empty"): ColorVariants => ({
  background: `var(--option-${name}-bg)`,
  foreground: `var(--option-${name}-fg)`,
  color: `var(--option-${name})`,
});

const hexVar = (hex: string): ColorVariants => ({
  background: `color-mix(in srgb, #${hex} 12%, var(--background))`,
  foreground: `color-mix(in srgb, #${hex} 50%, var(--foreground))`,
  color: `#${hex}`,
});

const namedColorsMap = {
  red: optionVar("red"),
  orange: optionVar("orange"),
  amber: optionVar("amber"),
  yellow: optionVar("yellow"),
  lime: optionVar("lime"),
  green: optionVar("green"),
  emerald: optionVar("emerald"),
  teal: optionVar("teal"),
  cyan: optionVar("cyan"),
  sky: optionVar("sky"),
  blue: optionVar("blue"),
  indigo: optionVar("indigo"),
  violet: optionVar("violet"),
  purple: optionVar("purple"),
  fuchsia: optionVar("fuchsia"),
  gray: optionVar("gray"),
} as const satisfies Record<NamedColor, ColorVariants>;

export const emptyColor: ColorVariants = optionVar("empty");

/** A dot in a stage's colour; a stage that is still empty is drawn as a ring. */
export const colorDotStyle = (color: string): CSSProperties =>
  color === emptyColor.color
    ? { boxShadow: `inset 0 0 0 1.5px ${color}` }
    : { backgroundColor: color };

/** Resolve any OptionColor (named or hex) to CSS color variants. */
export const resolveOptionColor = (color: OptionColor): ColorVariants => {
  const namedColor = NAMED_COLORS.find((candidate) => candidate === color);
  if (namedColor !== undefined) {
    return namedColorsMap[namedColor];
  }
  return hexVar(color);
};

/** What only tells things apart (a matter, a tag, a person): the sky palette in
 *  its order, then gray. */
export const paletteColors = [
  "blue",
  "yellow",
  "violet",
  "fuchsia",
  "indigo",
  "teal",
  "orange",
  "purple",
  "gray",
] as const satisfies readonly NamedColor[];

export type PaletteColor = (typeof paletteColors)[number];

/** Failed, careful, done. A person picks them for a list whose values mean
 *  that; stella never assigns one by itself. */
export const statusColors = [
  "red",
  "amber",
  "green",
] as const satisfies readonly NamedColor[];

/** Every colour an option of a list can take. */
export const optionColors = [...paletteColors, ...statusColors] as const;

type StatusColor = (typeof statusColors)[number];

/** The palette colour of each name the palette does not offer: status names
 *  where nothing is meant, and names from before the palette.
 *  [test: scripts/sky-palette.test.ts] */
const PALETTE_COLOR_OF_NAME = {
  red: "fuchsia",
  amber: "yellow",
  green: "teal",
  lime: "yellow",
  emerald: "teal",
  cyan: "teal",
  sky: "blue",
} as const satisfies Record<
  StatusColor | Exclude<NamedColor, PaletteColor>,
  PaletteColor
>;

const isOutsidePalette = (
  color: string,
): color is keyof typeof PALETTE_COLOR_OF_NAME =>
  Object.hasOwn(PALETTE_COLOR_OF_NAME, color);

/** The palette colour of a stored name; null for a former hex. */
export const paletteColorOf = (color: OptionColor): PaletteColor | null =>
  isOutsidePalette(color)
    ? PALETTE_COLOR_OF_NAME[color]
    : (paletteColors.find((candidate) => candidate === color) ?? null);

/** Which of the colours on offer a list's stored colour is; null for a hex. */
export const optionColorOf = (color: OptionColor) =>
  optionColors.find((candidate) => candidate === color) ??
  paletteColorOf(color);

/** The palette colour a new option gets by its place in the list. */
export const paletteColorAt = (index: number): PaletteColor =>
  paletteColors[index % paletteColors.length] ?? "gray";
