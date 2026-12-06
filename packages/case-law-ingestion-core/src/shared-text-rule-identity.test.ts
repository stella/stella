import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { normalizePlainTextInput, toPlainText } from "./plain-text";
import { PLAIN_TEXT_CONTROL_CHARACTER_REASON } from "./plain-text-controls";
import {
  classifySharedTextRuleIdentity,
  mayContainRtfResidue,
  RTF_RESIDUE_RULE_ID,
  rtfResidueEvidence,
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  SHARED_TEXT_RULE_MAX_EPOCH,
  sharedTextRuleEpoch,
  sharedTextRuleVersion,
} from "./shared-text-rule-identity";

const baseline = sharedTextRuleVersion(RTF_RESIDUE_RULE_ID, null);
const next = { [RTF_RESIDUE_RULE_ID]: baseline + 1 };

test("installing the baseline registry leaves legacy rows current", () => {
  expect(sharedTextRuleEpoch(null)).toBe(SHARED_TEXT_RULE_BASELINE_EPOCH);
  expect(sharedTextRuleEpoch({})).toBe(SHARED_TEXT_RULE_BASELINE_EPOCH);
  expect(sharedTextRuleEpoch(SHARED_TEXT_RULE_BASELINE_VERSIONS)).toBe(
    SHARED_TEXT_RULE_BASELINE_EPOCH,
  );
  expect(
    classifySharedTextRuleIdentity(
      null,
      {},
      SHARED_TEXT_RULE_BASELINE_VERSIONS,
    ),
  ).toBe("current");
  expect(sharedTextRuleEpoch(SHARED_TEXT_RULE_CURRENT_VERSIONS)).toBe(
    SHARED_TEXT_RULE_CURRENT_EPOCH,
  );
});

test("advancing a rule increases the indexed epoch within its storage bound", () => {
  assertProperty(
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

test("only conclusive absence makes a stale identity eligible for metadata-only work", () => {
  expect(classifySharedTextRuleIdentity(null, {}, next)).toBe("replay");
  expect(
    classifySharedTextRuleIdentity(
      null,
      { [RTF_RESIDUE_RULE_ID]: "present" },
      next,
    ),
  ).toBe("replay");
  expect(
    classifySharedTextRuleIdentity(
      null,
      { [RTF_RESIDUE_RULE_ID]: "absent" },
      next,
    ),
  ).toBe("metadata-only");
  expect(
    classifySharedTextRuleIdentity(
      next,
      {},
      SHARED_TEXT_RULE_BASELINE_VERSIONS,
    ),
  ).toBe("current");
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

const rtfFragment = fc.oneof(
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

test("the stored candidate predicate covers RTF rule disagreements", () => {
  const currentOutput = (input: string) => {
    const result = toPlainText(input);
    return result.isOk()
      ? { text: result.value.valueOf() }
      : { refusal: result.error.reason };
  };
  // Version 1 interpreted any alphabetic backslash word as RTF at this boundary.
  const versionOneRtfSyntax = /\\(?:[A-Za-z]+-?\d*\b|'[0-9a-fA-F]{2})/u;
  const baselineOutput = (input: string) => {
    const result = normalizePlainTextInput(input);
    if (result.isErr()) {
      return { refusal: result.error.reason };
    }
    return !versionOneRtfSyntax.test(result.value)
      ? { text: result.value }
      : { refusal: "rtf-syntax" };
  };
  const disagrees = (input: string) =>
    JSON.stringify(baselineOutput(input)) !==
    JSON.stringify(currentOutput(input));

  expect(disagrees(String.raw`folder\report`)).toBe(true);
  const discarded = String.raw`<!-- {\rtf1} -->Body`;
  expect(baselineOutput(discarded)).toEqual({ text: "Body" });
  expect(mayContainRtfResidue(discarded)).toBe(true);

  assertProperty(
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
      expect(
        classifySharedTextRuleIdentity(
          null,
          { [RTF_RESIDUE_RULE_ID]: preserved },
          next,
        ),
      ).toBe("replay");
    }),
  );
});

test("the stored candidate predicate covers every prohibited C0 control", () => {
  const controls = Array.from({ length: 32 }, (_, code) => code).filter(
    (code) => code !== 9 && code !== 10 && code !== 13,
  );
  expect(toPlainText("a\tb\r\nc").isOk()).toBe(true);

  assertProperty(
    "the stored candidate predicate covers every prohibited C0 control",
    fc.property(fc.constantFrom(...controls), fc.boolean(), (code, comment) => {
      const control = String.fromCodePoint(code);
      const input = comment
        ? `<!-- ${control} -->Published`
        : `abc${control}def`;
      const result = toPlainText(input);
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.reason).toBe(PLAIN_TEXT_CONTROL_CHARACTER_REASON);
      }
      expect(mayContainRtfResidue(input)).toBe(true);
      expect(
        rtfResidueEvidence({ projection: "complete", storedText: input }),
      ).toBe("present");
    }),
  );

  const both = toPlainText("{\\rtf1 encoded\u0003}");
  expect(both.isErr()).toBe(true);
  if (both.isErr()) {
    expect(both.error.reason).toBe(PLAIN_TEXT_CONTROL_CHARACTER_REASON);
  }
  expect(toPlainText("A &amp;#3; B").isErr()).toBe(true);
  expect(mayContainRtfResidue("A &amp;#3; B")).toBe(true);
});
