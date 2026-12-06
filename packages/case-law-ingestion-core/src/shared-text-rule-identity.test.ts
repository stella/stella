import { expect, test } from "bun:test";
import fc from "fast-check";

import { rtfControlResidueMatchesIn } from "@stll/case-law-parsers/rtf-reader";
import { assertProperty } from "@stll/property-testing";

import { normalizePlainTextInput, toPlainText } from "./plain-text";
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
  sharedTextRuleReplayAudiences,
  sharedTextRuleVersion,
} from "./shared-text-rule-identity";

const baseline = sharedTextRuleVersion(RTF_RESIDUE_RULE_ID, null);
const next = { [RTF_RESIDUE_RULE_ID]: baseline + 1 };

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

test("the stored candidate predicate covers both directions of RTF rule disagreement", () => {
  const baselineOutput = (input: string) => {
    const result = toPlainText(input);
    return result.isOk()
      ? { text: result.value.valueOf() }
      : { refusal: result.error.reason };
  };
  // Compare the full result with the parser's registered control detector
  // at the same normalization boundary. Both predicates are real owners.
  const alternativeOutput = (input: string) => {
    const result = normalizePlainTextInput(input);
    if (result.isErr()) {
      return { refusal: result.error.reason };
    }
    return rtfControlResidueMatchesIn(result.value).next().done
      ? { text: result.value }
      : { refusal: "rtf-syntax" };
  };
  const disagrees = (input: string) =>
    JSON.stringify(baselineOutput(input)) !==
    JSON.stringify(alternativeOutput(input));

  expect(disagrees(String.raw`folder\report`)).toBe(true);
  expect(disagrees("&#92;~")).toBe(true);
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
