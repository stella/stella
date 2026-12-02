import { parseDecimalToken } from "@stll/agent-input/numeric-token";

/**
 * The collection toolbar row's measure reads computed styles: a computed CSS
 * length in pixels (`getComputedStyle` writes lengths as
 * `12px`, `-4.5px`); 0 for anything else (`auto`, `normal`, an empty value).
 */
export const cssPixels = (value: string): number =>
  value.endsWith("px")
    ? parseDecimalToken(value.slice(0, -"px".length)).unwrapOr(0)
    : 0;
