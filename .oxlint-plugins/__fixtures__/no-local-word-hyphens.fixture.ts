// expect-error-fixture
export const fixture = String.raw`
import {
  normalizeWordHyphens,
  WORD_NON_BREAKING_HYPHEN,
} from "@stll/legal-ast/word-hyphens";

// expect-error: no-local-word-hyphens/no-local-word-hyphens
const nonBreakingCode = "\u001e";
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const optionalCode = "x\x1Fy";
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const braced = "\u{1e}";
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const pattern = /[\u001e\u001f]/u;
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const hexPattern = /\x1e/gu;
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const built = String.fromCodePoint(0x1e);
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const decimal = String.fromCharCode(31);
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const stringPattern = new RegExp("\\u001e", "gu");
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const hyphenPattern = /\u2011/u;
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const escapedHyphen = "\u2011";
// expect-error: no-local-word-hyphens/no-local-word-hyphens
const literalHyphen = "‑";

// expect-clean: no-local-word-hyphens/no-local-word-hyphens
const read = (text: string) => normalizeWordHyphens(text);
// expect-clean: no-local-word-hyphens/no-local-word-hyphens
const emitted = WORD_NON_BREAKING_HYPHEN;
// expect-clean: no-local-word-hyphens/no-local-word-hyphens
const dashes = "[-‐‑‒–—]";
// expect-clean: no-local-word-hyphens/no-local-word-hyphens
const gzip = (bytes: Uint8Array) => bytes[0] === 0x1f;
// expect-clean: no-local-word-hyphens/no-local-word-hyphens
const escapedBackslash = /\\x1e/u;
// expect-clean: no-local-word-hyphens/no-local-word-hyphens
const other = String.fromCodePoint(0x2d);
`;
