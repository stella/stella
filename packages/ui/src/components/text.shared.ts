// The text primitive's contract, shared by its two renderers: the web's
// (./text.tsx, a <span>) and React Native's (./text.native.tsx). A role names
// what the text is for (a row's title, a caption, a section label); both
// renderers set it at the same Tailwind size and in the same face, so a
// heading on a phone reads as one on the web does.
//
// A browser derives a weight from one font family; a phone does not: every
// weight is its own embedded font. So a role names its weight, and each
// renderer spells that its own way (`font-medium` on the web, the
// `DMSans-Medium` face on a phone).

import type { ReactNode } from "react";

/** Each role's size, colour and spacing, as Tailwind classes. */
export const TEXT_VARIANT_CLASS_NAMES = {
  body: "text-base",
  /** A list row's name. */
  rowTitle: "text-base",
  caption: "text-sm text-muted-foreground",
  /** A quiet label over or beside content: the size of a small control's
   *  label (`xs` buttons, an `ActionRow`'s compact controls). */
  meta: "text-xs text-muted-foreground",
  /** A notice that something failed. */
  error: "text-sm text-destructive-foreground",
  label: "text-sm",
  /** A button's label. */
  button: "text-base",
  /** The name over a group of rows: the web's `ListGroupTitle`. */
  section: "text-sm",
  headline: "text-lg",
  /** The one large line a screen opens with: the web heading's `title`. */
  title: "text-2xl tracking-tight",
  /** A sign-in page's heading: matches `Heading variant="display"` (`text-3xl`). */
  display: "text-3xl leading-tight tracking-tight",
  /** A small bordered tag, as the beta is marked. */
  badge: "text-[length:var(--text-3xs)] text-muted-foreground",
  /** An inline link in a caption, underlined as legal links are. */
  link: "text-sm text-muted-foreground underline",
} as const;

export type TextVariant = keyof typeof TEXT_VARIANT_CLASS_NAMES;

export type TextFace = {
  readonly weight: "light" | "regular" | "medium" | "semibold" | "bold";
};

/**
 * The embedded DM Sans face, the web's typeface, for each weight, by the
 * name the app registers it under (`SANS_FONTS` in apps/mobile/app.config.ts).
 */
export const SANS_FACES = {
  light: "DMSans-Light",
  regular: "DMSans-Regular",
  medium: "DMSans-Medium",
  semibold: "DMSans-SemiBold",
  bold: "DMSans-Bold",
} as const satisfies Record<TextFace["weight"], string>;

const sans = (weight: TextFace["weight"]): TextFace => ({ weight });

/** The face each role is set in. */
export const TEXT_VARIANT_FACES = {
  body: sans("regular"),
  rowTitle: sans("medium"),
  caption: sans("regular"),
  meta: sans("medium"),
  error: sans("regular"),
  label: sans("medium"),
  button: sans("medium"),
  section: sans("medium"),
  headline: sans("semibold"),
  title: sans("light"),
  display: sans("light"),
  badge: sans("medium"),
  link: sans("regular"),
} as const satisfies Record<TextVariant, TextFace>;

/** The props every text renderer accepts, with one meaning. */
export type TextContract = {
  variant?: TextVariant;
  children?: ReactNode;
};
