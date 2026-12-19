// PDF content-stream colours come from @stll/brand or the named neutrals
// below. The no-raw-pdf-color-operators rule keeps literal channels here.

import { NEUTRAL_SRGB } from "@stll/brand";
import type { SrgbColor } from "@stll/brand";

/** A grey with every channel at `level` (0 black, 1 white). */
const grey = (level: number): SrgbColor => [level, level, level];

/** The neutrals PDF output draws with, by role. */

export const PDF_NEUTRALS = {
  black: NEUTRAL_SRGB.black,
  white: NEUTRAL_SRGB.white,
  /** The signature stamp's signer name. */
  stampName: grey(0.1),
  /** The signature stamp's signing details. */
  stampDetail: [0.357, 0.373, 0.4],
  /** The grid of a table preview. */
  tableRule: grey(0.7),
  /** The repeated header row of a table preview. */
  tableHeaderFill: grey(0.93),
} as const;

// A channel as a content-stream number: rounded to three decimals and printed
// in its shortest form, so `0.35` stays `0.35`, `0.34902` is `0.349` and the
// ends are `0` and `1`.
const pdfChannel = (value: number): string =>
  String(Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000);

const channels = ([red, green, blue]: SrgbColor): string =>
  `${pdfChannel(red)} ${pdfChannel(green)} ${pdfChannel(blue)}`;

/** The `rg` operator that sets the non-stroking (fill and text) colour. */
export const pdfFillColor = (color: SrgbColor): string =>
  `${channels(color)} rg`;

/** The `RG` operator that sets the stroking colour. */
export const pdfStrokeColor = (color: SrgbColor): string =>
  `${channels(color)} RG`;
