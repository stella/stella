import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { RTF_CONTROLS } from "./rtf-control-vocabulary";
import { containsRtfResidueEvidence, rtfResidueEvidenceIn } from "./rtf-reader";

const matches = (text: string) => Array.from(rtfResidueEvidenceIn(text));

const CONTROL_WORDS = RTF_CONTROLS.filter((control) =>
  /^[a-zA-Z]+$/u.test(control),
);
const CONTROL_SYMBOLS = RTF_CONTROLS.filter(
  (control) => !/^[a-zA-Z]+$/u.test(control),
);

test("the specification vocabulary is sorted, unique and covers its sections", () => {
  expect(Array.from(RTF_CONTROLS)).toEqual(RTF_CONTROLS.toSorted());
  expect(new Set(RTF_CONTROLS).size).toBe(RTF_CONTROLS.length);
  for (const control of [
    "loch",
    "hich",
    "dbch",
    "af",
    "ltrch",
    "rtlch",
    "uc",
    "upr",
    "ud",
    "pard",
    "plain",
    "par",
    "line",
    "tab",
    "fonttbl",
    "pict",
    "object",
    "maccPr",
    "*",
    "'",
    "\\",
    "{",
    "}",
    "\n",
    "\r",
  ]) {
    expect(RTF_CONTROLS.some((entry) => entry === control)).toBe(true);
  }
});

test("every known control word is literal alone and evidence when chained", () => {
  for (const word of CONTROL_WORDS) {
    expect(matches(`\\${word}`)).toEqual([]);
    expect(matches(`\\pard\\${word}`)).toEqual([
      { index: 0, matched: `\\pard\\${word}` },
    ]);
    expect(matches(`\\${word} \\plain`)).toEqual([
      { index: 0, matched: `\\${word} \\plain` },
    ]);
  }
});

test("control symbols require lexical evidence of a glyph or a chain", () => {
  for (const symbol of CONTROL_SYMBOLS) {
    const written = symbol === "'" ? "'7a" : symbol;
    expect(containsRtfResidueEvidence(`\\${written}`)).toBe(symbol === "'");
    expect(containsRtfResidueEvidence(`\\pard\\${written}`)).toBe(
      ["'", "~", "_", "-"].includes(symbol),
    );
  }
});

test("every chained control word accepts RTF delimiters and optional signed parameters", () => {
  for (const word of CONTROL_WORDS) {
    for (const delimiter of [" ", "\t", "\n", "\r", ".", "\\", "{", "}"]) {
      expect(matches(`\\pard\\${word}${delimiter}Continued`)).toEqual([
        { index: 0, matched: `\\pard\\${word}` },
      ]);
    }
  }
  expect(matches("\\pard\\fs-24 Continued")).toHaveLength(1);
  expect(matches("\\plain\\pard24")).toHaveLength(1);
  expect(matches("\\plain\\PARD ")).toHaveLength(0);
});

test("unknown and malformed control words do not chain", () => {
  for (const text of [
    String.raw`\plain\noise`,
    String.raw`\plain\pard24X`,
    String.raw`\plain\pardish `,
    `\\plain\\${"a".repeat(33)} `,
    String.raw`\plain\u-`,
    String.raw`\a\ab finding`,
  ]) {
    expect(matches(text)).toEqual([]);
  }
  expect(matches(String.raw`\plain\u-1`)).toHaveLength(1);
});

test.each([
  { text: String.raw`{\rtf1\ansi court}`, matched: String.raw`{\rtf1` },
  { text: String.raw`{{\rtf1 court}}`, matched: String.raw`{\rtf1` },
  { text: String.raw`{\header\b Opinion}`, matched: String.raw`\header\b` },
  {
    text: String.raw`C:\folder\file{\rtf1 court}`,
    matched: String.raw`{\rtf1`,
  },
  { text: String.raw`{\rtf court}`, matched: String.raw`{\rtf` },
  { text: "Odůvodnění {\\*\\blipuid 5f2a}", matched: String.raw`{\*\blipuid` },
  {
    text: String.raw`{\*\inventeddestination text}`,
    matched: String.raw`{\*\inventeddestination`,
  },
  {
    text: String.raw`\shppict \pict\picprop\shplid1025 \picw16113\pich26 text`,
    matched: String.raw`\shppict \pict\picprop\shplid1025 \picw16113\pich26`,
  },
  {
    text: String.raw`\*\shppict\pict\picw16113\pngblip 8950`,
    matched: String.raw`\shppict\pict\picw16113\pngblip`,
  },
])("RTF document evidence is residue: $text", ({ text, matched }) => {
  expect(matches(text)).toEqual([{ index: text.indexOf(matched), matched }]);
});

// Invented OCR-shaped court text and paths, in several scripts.
test.each([
  String.raw`the court \vas asked to ta\modify the order`,
  String.raw`District Judge \~ said \_ nothing`,
  String.raw`\par court`,
  String.raw`\rtf1 court`,
  String.raw`\par one \par two`,
  String.raw`\yith\vas\noise`,
  String.raw`Software\Vendor\App`,
  String.raw`docs\template\header.doc`,
  String.raw`docs\template\header`,
  String.raw`\date\time`,
  String.raw`\b\s`,
  String.raw`\b\f`,
  String.raw`\{\rtf1 court}`,
  String.raw`\{\*\generator court}`,
  String.raw`{\rtf_label}`,
  String.raw`{\rtf1_label}`,
  String.raw`{\*\generator_label}`,
  // Bun prints non-ASCII in a raw template as \u escapes, so these are plain strings.
  "суд \\vas решил \\par дело",
  "το δικαστήριο \\i αποφάσισε",
  "法院\\par判决\\v书",
  String.raw`\\`,
])("a literal backslash is court text: %s", (text) => {
  expect(matches(text)).toEqual([]);
  expect(containsRtfResidueEvidence(text)).toBe(false);
});

test.each([
  String.raw`C:\b\i\f\u\v\s`,
  String.raw`\\server\par\pard`,
  String.raw`(C:\b\i)`,
  String.raw`[\\server\par\pard]`,
])("complete paths are literal: %s", (text) => {
  expect(matches(text)).toEqual([]);
});

test("paths do not consume adjacent evidence", () => {
  const text = String.raw`C:\b\i Text\pard\plain Continued`;
  expect(matches(text)).toEqual([
    { index: text.lastIndexOf("\\pard"), matched: "\\pard\\plain" },
  ]);
  for (const adjacent of [
    String.raw`C:\file"\pard\plain`,
    String.raw`"C:\file"\pard\plain`,
    String.raw`C:\file)\pard\plain`,
    String.raw`\\server\share"\pard\plain`,
  ]) {
    expect(matches(adjacent)).toEqual([
      { index: adjacent.lastIndexOf("\\pard"), matched: "\\pard\\plain" },
    ]);
  }
});

test.each([
  {
    text: String.raw`Held:\par\pard Continued`,
    index: 5,
    matched: "\\par\\pard",
  },
  {
    text: String.raw`Note:\pard\plain Continued`,
    index: 5,
    matched: "\\pard\\plain",
  },
])(
  "a drive letter inside a word is not a path: $text",
  ({ text, index, matched }) => {
    expect(matches(text).at(0)).toEqual({ index, matched });
  },
);

// Base text without a backslash or an opening brace cannot carry evidence of
// its own or complete a signature around the inserted word.
const courtText = fc
  .string({ unit: "grapheme", maxLength: 80 })
  .map((text) => text.replaceAll(/[\\{]/gu, ""));
const backslashWord = fc.tuple(
  fc
    .oneof(
      fc.constantFrom(...CONTROL_WORDS),
      fc.stringMatching(/^[a-zA-Z]{1,12}$/u),
    )
    .filter((word) => word !== "u"),
  fc.option(fc.integer({ min: -32_768, max: 32_767 }), { nil: undefined }),
);

test("one backslashed word inserted into court text never makes it residue", async () => {
  await assertProperty(
    "one backslashed word inserted into court text never makes it residue",
    fc.property(
      courtText,
      backslashWord,
      fc.nat(),
      (text, [word, parameter], at) => {
        const index = at % (text.length + 1);
        const inserted = `${text.slice(0, index)}\\${word}${parameter ?? ""}${text.slice(index)}`;
        expect(inserted).toContain(`\\${word}`);
        expect(containsRtfResidueEvidence(inserted)).toBe(false);
      },
    ),
  );
});

test("an RTF signature after court text is always residue", async () => {
  await assertProperty(
    "an RTF signature after court text is always residue",
    fc.property(fc.string({ unit: "grapheme", maxLength: 80 }), (text) => {
      const appended = `${text} {\\rtf1`;
      expect(matches(appended).at(-1)).toEqual({
        index: appended.length - "{\\rtf1".length,
        matched: "{\\rtf1",
      });
    }),
  );
});
