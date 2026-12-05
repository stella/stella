import { expect, test } from "bun:test";
import fc from "fast-check";

import { rtfControlResidueMatchesIn } from "@stll/case-law-parsers/rtf-reader";
import { assertProperty } from "@stll/property-testing";

import { toPlainText } from "./plain-text";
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
  )
  .map(([fragments, depth]) => {
    const canonical = fragments.join(" ");
    return { canonical, stored: asEntityLayers(canonical, depth) };
  });

test("the stored candidate predicate covers both directions of RTF rule disagreement", () => {
  // The RTF reader's control vocabulary supplies a realistic alternative to
  // the baseline plain-text rule. Neither detector is reimplemented here.
  const disagrees = (stored: string, canonical: string) => {
    const baselineResult = toPlainText(stored);
    const baselineRejectsRtf =
      baselineResult.isErr() && baselineResult.error.reason === "rtf-syntax";
    const readerRejectsRtf = !rtfControlResidueMatchesIn(canonical).next().done;
    return baselineRejectsRtf !== readerRejectsRtf;
  };

  expect(disagrees(String.raw`folder\report`, String.raw`folder\report`)).toBe(
    true,
  );
  expect(disagrees("&#92;~", String.raw`\~`)).toBe(true);

  assertProperty(
    "the stored candidate predicate covers both directions of RTF rule disagreement",
    fc.property(renderedFixture, ({ stored, canonical }) => {
      const baselinePlain = toPlainText(stored);
      if (!disagrees(stored, canonical)) {
        return;
      }

      expect(mayContainRtfResidue(stored)).toBe(true);
      const preserved = rtfResidueEvidence({
        projection: "complete",
        storedText: [{ details: { canonical } }],
      });
      expect(preserved).toBe("present");

      // A refused field can be projected to an empty name and lose its reason.
      // Even if normalization decoded the only marker, that legacy projection
      // does not become evidence of absence.
      const legacyOutput = baselinePlain.isOk() ? baselinePlain.value : "";
      const projected = rtfResidueEvidence({
        projection: baselinePlain.isOk() ? "complete" : "incomplete",
        storedText: [{ courtName: legacyOutput }],
      });
      expect(projected).not.toBe("absent");
      expect(
        classifySharedTextRuleIdentity(
          null,
          { [RTF_RESIDUE_RULE_ID]: projected },
          next,
        ),
      ).toBe("replay");
    }),
  );
});
