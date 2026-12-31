/**
 * The fonts visible stamps are drawn in, and the shaper that sets text in
 * them.
 *
 * A fallback chain: DejaVu Sans for Latin, Greek, Cyrillic, Arabic and
 * Hebrew, then Noto subsets for Devanagari, Thai, CJK and Hangul (built by
 * `src/scripts/subset-stamp-fonts.ts`; licences beside them in `fonts/`).
 * Each character takes the first face that owns its script, and a character
 * of no particular script (digits, punctuation, spaces) stays in the face
 * of the text around it.
 *
 * The bold chain, for the signer name, puts DejaVu Sans Bold (the same
 * DejaVu 2.37 release, under the same licence) before the regular chain:
 * a character Bold cannot draw falls back to the regular faces.
 *
 * Imported as file assets rather than read from a path next to this module:
 * `bun build --compile` embeds an imported asset in the binary, while a path
 * built from `import.meta.dir` points into a source tree the compiled image
 * does not have. The shaper's WebAssembly is embedded the same way and
 * handed to it as bytes. Loaded on first use, so importing this module can
 * never fail the API's startup.
 */

import { panic } from "better-result";

import { loadOnce } from "@stll/concurrency/load-once";
import {
  getShaper,
  parseSfnt,
  type SfntFont,
  type Shaper,
} from "@stll/folio-core/text-shaping";
import dejaVuBoldPath from "@stll/pdf-engine/fonts/DejaVuSans-Bold.ttf" with { type: "file" };
import dejaVuLicensePath from "@stll/pdf-engine/fonts/DejaVuSans-LICENSE.txt" with { type: "file" };
import dejaVuPath from "@stll/pdf-engine/fonts/DejaVuSans.ttf" with { type: "file" };
import cjkLicensePath from "@stll/pdf-engine/fonts/NotoSansCJK-LICENSE.txt" with { type: "file" };
import devanagariLicensePath from "@stll/pdf-engine/fonts/NotoSansDevanagari-LICENSE.txt" with { type: "file" };
import devanagariPath from "@stll/pdf-engine/fonts/NotoSansDevanagari-Subset.ttf" with { type: "file" };
import hangulPath from "@stll/pdf-engine/fonts/NotoSansKR-Subset.ttf" with { type: "file" };
import hanPath from "@stll/pdf-engine/fonts/NotoSansSC-Subset.ttf" with { type: "file" };
import thaiLicensePath from "@stll/pdf-engine/fonts/NotoSansThai-LICENSE.txt" with { type: "file" };
import thaiPath from "@stll/pdf-engine/fonts/NotoSansThai-Subset.ttf" with { type: "file" };

import textShaperPath from "#text-shaper.wasm" with { type: "file" };

/** One face of the stamp's fallback chain. */
export type StampFace = {
  /**
   * Names the face in the PDF resources and seeds its subset tag, so it
   * must stay the same between the two signing phases.
   */
  key: string;
  font: SfntFont;
  /** Characters this face is the first choice for. */
  owns: RegExp;
};

export type StampFonts = {
  /** In fallback order. */
  faces: readonly StampFace[];
  /** The bold chain, in fallback order; ends with every face of `faces`. */
  bold: readonly StampFace[];
  shaper: Shaper;
};

/** The stamp fonts with the bold chain as the one to set text in. */
export const boldStampFonts = (fonts: StampFonts): StampFonts => ({
  ...fonts,
  faces: fonts.bold,
});

const LATIN_GREEK_CYRILLIC_ARABIC_HEBREW =
  /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}]/u;

const BOLD_SOURCE = {
  key: "DejaVuSansBold",
  path: dejaVuBoldPath,
  owns: LATIN_GREEK_CYRILLIC_ARABIC_HEBREW,
} as const;

const FACE_SOURCES = [
  {
    key: "DejaVuSans",
    path: dejaVuPath,
    owns: LATIN_GREEK_CYRILLIC_ARABIC_HEBREW,
  },
  {
    key: "NotoSansDevanagari",
    path: devanagariPath,
    owns: /\p{Script=Devanagari}/u,
  },
  { key: "NotoSansThai", path: thaiPath, owns: /\p{Script=Thai}/u },
  {
    key: "NotoSansSC",
    path: hanPath,
    // Ideographs, kana, and the CJK punctuation and fullwidth forms that
    // belong with them.
    owns: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFFEF]/u,
  },
  { key: "NotoSansKR", path: hangulPath, owns: /\p{Script=Hangul}/u },
] as const;

/** DejaVu Sans and DejaVu Sans Bold share one licence. */
const LICENSE_PATHS = [
  dejaVuLicensePath,
  cjkLicensePath,
  devanagariLicensePath,
  thaiLicensePath,
] as const;

const readFace = async ({
  key,
  owns,
  path,
}: (typeof FACE_SOURCES)[number] | typeof BOLD_SOURCE): Promise<StampFace> => {
  const parsed = parseSfnt(new Uint8Array(await Bun.file(path).bytes()));
  if (parsed.isErr()) {
    // The faces are built and committed with the code; one that does not
    // parse is a broken build, not a runtime condition.
    return panic(`The stamp font ${key} does not parse`, parsed.error);
  }
  return { font: parsed.value, key, owns };
};

const readFonts = async (): Promise<StampFonts> => {
  const [faces, boldFace, shaper] = await Promise.all([
    Promise.all(FACE_SOURCES.map(readFace)),
    readFace(BOLD_SOURCE),
    Bun.file(textShaperPath)
      .bytes()
      .then(async (wasm) => await getShaper({ wasm })),
  ]);
  return { bold: [boldFace, ...faces], faces, shaper };
};

export const loadStampFonts = loadOnce(readFonts);

/** The fonts' licences, shipped with them wherever they are embedded. */
export const loadStampFontLicenses = async (): Promise<string[]> =>
  await Promise.all(
    LICENSE_PATHS.map(async (path) => await Bun.file(path).text()),
  );
