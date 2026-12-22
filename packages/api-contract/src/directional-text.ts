import { stripDirectionalControls } from "./display-name";

/**
 * Plain text that keeps its order whatever script its values are in, for a
 * line rendered as one string (`BidiText` does it for elements). A neutral
 * mark between two values, such as an arrow, takes the values' direction
 * unless each is isolated and the line states its own.
 */

/** `value` as one unit that neither reorders its line nor is reordered. */
export const isolatedText = (value: string): string =>
  `\u2068${stripDirectionalControls(value)}\u2069`;

/** `line` read in `direction`, whatever text surrounds it. */
export const directedLine = (line: string, direction: "ltr" | "rtl"): string =>
  `${direction === "rtl" ? "\u2067" : "\u2066"}${line}\u2069`;
