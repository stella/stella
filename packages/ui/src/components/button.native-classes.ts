// The native Button's look as class names, apart from ./button.native.tsx so
// it can be read without React Native.

import { TOOLBAR_ROW_HEIGHT } from "../inspector/layout-tokens";
import { cn } from "../lib/utils";
import {
  BUTTON_PLAIN_VARIANT,
  BUTTON_VARIANT_TOKENS,
  type ButtonSize,
  type ButtonVariant,
} from "./button.shared";

/** A control's box: centred content inside the variant's border. */
const CONTROL = "items-center justify-center border";

/**
 * Every shared size in a phone's metrics. A text size grows to the platform's
 * 44-point touch target where the web relies on a coarse-pointer hit area; a
 * smaller control keeps its look and reaches the target through `slop`.
 */
const SIZES = {
  chip: {
    box: `${CONTROL} min-h-7 gap-1.5 rounded-full px-2.5`,
    label: "text-xs",
    slop: 8,
  },
  default: {
    box: `${CONTROL} min-h-11 gap-2 rounded-lg px-4`,
    label: "",
    slop: 0,
  },
  icon: { box: `${CONTROL} size-11 rounded-lg`, label: "", slop: 0 },
  "icon-lg": { box: `${CONTROL} size-12 rounded-lg`, label: "", slop: 0 },
  "icon-round": { box: `${CONTROL} size-7 rounded-full`, label: "", slop: 8 },
  "icon-sm": { box: `${CONTROL} size-8 rounded-lg`, label: "", slop: 6 },
  "icon-xl": { box: `${CONTROL} size-11 rounded-full`, label: "", slop: 0 },
  "icon-2xs": { box: `${CONTROL} size-5 rounded-md`, label: "", slop: 12 },
  "icon-xs": { box: `${CONTROL} size-7 rounded-md`, label: "", slop: 8 },
  // An action inside a line of text: no height, padding or border of its
  // own, so it sits at the size of its label; `slop` reaches the target.
  inline: { box: "items-center gap-1", label: "", slop: 8 },
  "inspector-row": {
    box: `${CONTROL} ${TOOLBAR_ROW_HEIGHT} justify-start gap-2 rounded-none px-3`,
    label: "",
    slop: 0,
  },
  lg: { box: `${CONTROL} min-h-12 gap-2 rounded-lg px-5`, label: "", slop: 0 },
  // One row of a list: full width, its content leading and top-aligned (a
  // glyph stays beside a title's first line), as tall as the content plus
  // the platform's row inset. The list draws the dividers between rows.
  row: { box: "min-h-11 w-full items-start gap-3 py-3", label: "", slop: 0 },
  sm: {
    box: `${CONTROL} min-h-9 gap-1.5 rounded-lg px-3`,
    label: "text-sm",
    slop: 0,
  },
  touch: {
    box: `${CONTROL} min-h-11 min-w-11 gap-2 rounded-lg px-4`,
    label: "",
    slop: 0,
  },
  xl: {
    box: `${CONTROL} min-h-14 gap-2 rounded-lg px-6`,
    label: "text-lg",
    slop: 0,
  },
  xs: {
    box: `${CONTROL} min-h-7 gap-1 rounded-md px-2`,
    label: "text-sm",
    slop: 8,
  },
} as const satisfies Record<
  ButtonSize,
  { box: string; label: string; slop: number }
>;

/**
 * A phone has no hover: a pressed button answers with the fill the web shows
 * on hover, or dims when it already has one. `selected` is the pressed state
 * held (a row open beside the list, a chosen option).
 */
const PRESS = {
  composer: { pressed: "active:opacity-80", selected: "" },
  default: { pressed: "active:opacity-80", selected: "" },
  destructive: { pressed: "active:bg-destructive/18", selected: "" },
  "destructive-outline": { pressed: "active:bg-destructive/4", selected: "" },
  "destructive-ghost": {
    pressed: "active:bg-destructive/10",
    selected: "bg-destructive/10",
  },
  ghost: { pressed: "active:bg-accent", selected: "bg-accent" },
  link: { pressed: "active:opacity-60", selected: "" },
  muted: { pressed: "active:bg-accent", selected: "bg-accent" },
  "muted-destructive": {
    pressed: "active:bg-destructive/10",
    selected: "bg-destructive/10",
  },
  outline: { pressed: "active:bg-accent", selected: "bg-accent" },
  secondary: { pressed: "active:bg-secondary/80", selected: "" },
  // No box to fill: the content dims under the finger, and a selected one
  // colours the border it always keeps, so choosing it moves nothing.
  plain: { pressed: "active:opacity-80", selected: "border-primary" },
} as const satisfies Record<
  ButtonVariant,
  { pressed: string; selected: string }
>;

/**
 * `plain` has no fill, no label colour and no size; like the web's, it does
 * not dim when disabled, because its content says it is unavailable. It keeps
 * a transparent border that only `selected` colours, the phone's stand-in for
 * the web's inset ring.
 */
const PLAIN = {
  shape: { box: "rounded-lg border-2 border-transparent", label: "", slop: 0 },
  tokens: { surface: "", label: "" },
} as const;

type NativeButtonClassNamesOptions = {
  className?: string | undefined;
  inactive: boolean;
  selected: boolean;
  size?: ButtonSize | null | undefined;
  variant?: ButtonVariant | null | undefined;
};

/**
 * The Pressable's and the label's classes, and the touch slop, for a button.
 * The caller's classes come last and win, as on the web: joined as they are,
 * the stylesheet's order would pick between `border-2` and a caller's
 * `border-0`.
 */
export const nativeButtonClassNames = ({
  className,
  inactive,
  selected,
  size,
  variant,
}: NativeButtonClassNamesOptions) => {
  const plain = variant === BUTTON_PLAIN_VARIANT;
  const shape = plain ? PLAIN.shape : SIZES[size ?? "default"];
  const tokens = plain
    ? PLAIN.tokens
    : BUTTON_VARIANT_TOKENS[variant ?? "default"];
  const press = PRESS[variant ?? "default"];
  const dimmed = plain ? "" : "opacity-64";
  const join = (names: string[]) =>
    names.filter((name) => name !== "").join(" ");
  return {
    label: join([
      tokens.label,
      variant === "link" ? "text-foreground underline" : "",
      shape.label,
    ]),
    pressable: cn(
      !plain && "flex-row",
      tokens.surface,
      shape.box,
      inactive ? dimmed : press.pressed,
      selected && press.selected,
      className,
    ),
    slop: shape.slop,
  };
};
