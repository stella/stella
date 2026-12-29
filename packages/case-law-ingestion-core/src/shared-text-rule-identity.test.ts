import { expect, test } from "bun:test";
import { decodeHTMLStrict } from "entities";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { normalizePlainTextInput, toPlainText } from "./plain-text";
import { PLAIN_TEXT_CONTROL_CHARACTER_REASON } from "./plain-text-controls";
import {
  containsTagLikeMarkup,
  TAG_LIKE_MARKUP_SOURCE,
} from "./plain-text-markup";
import {
  mayContainRtfResidue,
  RTF_RESIDUE_RULE_ID,
  rtfResidueEvidence,
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  SHARED_TEXT_RULE_MAX_EPOCH,
  sharedTextRuleEpoch,
  sharedTextRuleReplayAudiences,
  sharedTextRuleVersion,
} from "./shared-text-rule-identity";

const baseline = sharedTextRuleVersion(RTF_RESIDUE_RULE_ID, null);

test("a row owes every intervening audience even after a source leaves the latest one", () => {
  const declarations = [
    { version: 1, sources: ["test-a", "test-b"] },
    { version: 2, sources: ["test-a"] },
    { version: 3, sources: ["test-b"] },
    { version: 4, sources: ["test-c"] },
  ];
  const audiences = sharedTextRuleReplayAudiences(
    RTF_RESIDUE_RULE_ID,
    3,
    declarations,
  );
  const owesReplay = (source: string, stored: number) =>
    audiences.some(
      ({ version, sources }) => stored < version && sources.includes(source),
    );
  expect(owesReplay("test-a", 1)).toBe(true);
  expect(owesReplay("test-a", 2)).toBe(false);
  expect(owesReplay("test-b", 2)).toBe(true);
  expect(owesReplay("test-b", 3)).toBe(false);
  expect(owesReplay("test-c", 1)).toBe(false);
  expect(
    sharedTextRuleReplayAudiences(RTF_RESIDUE_RULE_ID, 5, declarations),
  ).toEqual([...declarations, { version: 5, sources: ["test-c"] }]);
});

test("installing the baseline registry leaves legacy rows current", () => {
  expect(sharedTextRuleEpoch(null)).toBe(SHARED_TEXT_RULE_BASELINE_EPOCH);
  expect(sharedTextRuleEpoch({})).toBe(SHARED_TEXT_RULE_BASELINE_EPOCH);
  expect(sharedTextRuleEpoch(SHARED_TEXT_RULE_BASELINE_VERSIONS)).toBe(
    SHARED_TEXT_RULE_BASELINE_EPOCH,
  );
  expect(sharedTextRuleEpoch(SHARED_TEXT_RULE_CURRENT_VERSIONS)).toBe(
    SHARED_TEXT_RULE_CURRENT_EPOCH,
  );
});

test("advancing a rule increases the indexed epoch within its storage bound", async () => {
  await assertProperty(
    "advancing a rule increases the indexed epoch within its storage bound",
    fc.property(
      fc.integer({ min: 0, max: SHARED_TEXT_RULE_MAX_EPOCH - 1 }),
      (delta) => {
        const earlier = { [RTF_RESIDUE_RULE_ID]: baseline + delta };
        const later = { [RTF_RESIDUE_RULE_ID]: baseline + delta + 1 };
        expect(sharedTextRuleEpoch(later)).toBe(
          sharedTextRuleEpoch(earlier) + 1,
        );
      },
    ),
  );
  expect(() =>
    sharedTextRuleEpoch({
      [RTF_RESIDUE_RULE_ID]: baseline + SHARED_TEXT_RULE_MAX_EPOCH + 1,
    }),
  ).toThrow("exceeds its storage bound");
});

test("a typed refusal gives positive evidence after a field is dropped", () => {
  expect(
    rtfResidueEvidence({
      projection: "incomplete",
      storedText: "",
      refusal: { rule: RTF_RESIDUE_RULE_ID, version: baseline },
    }),
  ).toBe("present");
  expect(
    rtfResidueEvidence({
      projection: "complete",
      storedText: [{ court: "Tribunal regional", notes: ["", 42, true, null] }],
    }),
  ).toBe("absent");
  expect(
    rtfResidueEvidence({
      projection: "incomplete",
      storedText: [{ court: "Tribunal regional" }],
    }),
  ).toBe("unknown");
});

const asEntityLayers = (value: string, depth: number) => {
  if (depth === 0) {
    return value;
  }
  const entity = value.replace(
    /[\\{}]/gu,
    (marker) => `&#${String(marker.codePointAt(0))};`,
  );
  return entity.replaceAll("&", () => `&${"amp;".repeat(depth - 1)}`);
};

const prohibitedC0 = Array.from({ length: 32 }, (_, code) => code).filter(
  (code) => code !== 9 && code !== 10 && code !== 13,
);
/** Word's non-breaking and optional hyphen codes, which read as text. */
const WORD_HYPHEN_CODES = new Set([0x1e, 0x1f]);
const encodedTextLayer = fc
  .tuple(fc.constantFrom(...prohibitedC0), fc.boolean())
  .map(([code, encoded]) =>
    encoded ? `abc&#${code};def` : `abc${String.fromCodePoint(code)}def`,
  );

const rtfFragment = fc.oneof(
  encodedTextLayer,
  fc.string({ maxLength: 32 }),
  fc.constantFrom(
    String.raw`folder\report`,
    String.raw`\~`,
    String.raw`{\rtf1\ansi}`,
    String.raw`\'b6`,
    String.raw`{\b \i}`,
  ),
);

const renderedFixture = fc
  .tuple(
    fc.array(rtfFragment, { minLength: 1, maxLength: 12 }),
    fc.integer({ min: 0, max: 10 }),
    fc.constantFrom("bare", "comment", "attribute", "tag", "cdata"),
  )
  .map(([fragments, depth, wrapper]) => {
    const canonical = fragments.join(" ");
    const text = asEntityLayers(canonical, depth);
    switch (wrapper) {
      case "bare":
        return text;
      case "comment":
        return `<!-- ${text} -->Body`;
      case "attribute":
        return `<span title="${text}">Body</span>`;
      case "tag":
        return `<span>${text}</span>`;
      case "cdata":
        return `<![CDATA[${text}]]>`;
      default:
        return wrapper satisfies never;
    }
  });

// Frozen v1 projection: before the control-character gate and the document-evidence rule.
const versionOneTag = new RegExp(TAG_LIKE_MARKUP_SOURCE, "gu");
const versionOneMarkupSection =
  /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<\?[A-Za-z][\s\S]*?(?:\?>|$)/gu;
const versionOneRtfSyntax = /\\(?:[A-Za-z]+-?\d*\b|'[0-9a-fA-F]{2})/u;

const baselineOutput = (input: string) => {
  let text = input;
  for (;;) {
    const normalized = decodeHTMLStrict(text)
      .replace(/\r\n?/gu, "\n")
      .replace(/[ \t]+/gu, " ")
      .split("\n")
      .map((line) => line.replace(/^ | $/gu, ""))
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
    const stripped = containsTagLikeMarkup(normalized)
      ? normalized
          .replace(
            versionOneMarkupSection,
            (_match, cdata: string | undefined) => cdata ?? "",
          )
          .replace(versionOneTag, " ")
      : normalized;
    if (stripped === text) {
      break;
    }
    text = stripped;
  }
  return versionOneRtfSyntax.test(text) ? { refusal: "rtf-syntax" } : { text };
};

test("the stored candidate predicate covers both directions of RTF rule disagreement", async () => {
  const currentOutput = (input: string) => {
    const result = toPlainText(input);
    return result.isOk()
      ? { text: result.value.valueOf() }
      : { refusal: result.error.reason };
  };
  const disagrees = (input: string) =>
    JSON.stringify(baselineOutput(input)) !==
    JSON.stringify(currentOutput(input));

  expect(disagrees(String.raw`folder\report`)).toBe(true);
  expect(disagrees("A &amp;#3; B")).toBe(true);
  expect(disagrees("<!-- \u0003 -->Body")).toBe(true);
  const discarded = String.raw`<!-- {\rtf1} -->Body`;
  expect(baselineOutput(discarded)).toEqual({ text: "Body" });
  expect(mayContainRtfResidue(discarded)).toBe(true);

  await assertProperty(
    "the stored candidate predicate covers both directions of RTF rule disagreement",
    fc.property(renderedFixture, (input) => {
      if (!disagrees(input)) {
        return;
      }

      expect(mayContainRtfResidue(input)).toBe(true);
      const preserved = rtfResidueEvidence({
        projection: "complete",
        storedText: [{ details: { preNormalization: input } }],
      });
      expect(preserved).toBe("present");
    }),
  );
});

test("the stored candidate predicate covers every prohibited C0 control", async () => {
  expect(toPlainText("a\tb\r\nc").isOk()).toBe(true);

  await assertProperty(
    "the stored candidate predicate covers every prohibited C0 control",
    fc.property(
      fc.constantFrom(...prohibitedC0),
      fc.boolean(),
      (code, comment) => {
        const control = String.fromCodePoint(code);
        const input = comment
          ? `<!-- ${control} -->Published`
          : `abc${control}def`;
        const result = normalizePlainTextInput(input);
        // Word's two hyphen codes are read as text; every other control is
        // refused. Both leave the evidence a replay is selected by.
        if (WORD_HYPHEN_CODES.has(code)) {
          expect(result.isOk()).toBe(true);
        } else {
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(result.error.reason).toBe(
              PLAIN_TEXT_CONTROL_CHARACTER_REASON,
            );
          }
        }
        expect(mayContainRtfResidue(input)).toBe(true);
        expect(
          rtfResidueEvidence({ projection: "complete", storedText: input }),
        ).toBe("present");
      },
    ),
  );

  const both = toPlainText("{\\rtf1 encoded\u0003}");
  expect(both.isErr()).toBe(true);
  if (both.isErr()) {
    expect(both.error.reason).toBe(PLAIN_TEXT_CONTROL_CHARACTER_REASON);
  }
  expect(toPlainText("A &amp;#3; B").isErr()).toBe(true);
  expect(mayContainRtfResidue("A &amp;#3; B")).toBe(true);
});
