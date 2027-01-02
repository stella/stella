import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { printedAnchor } from "@stll/legal-ast/provision-wording";
import { assertProperty } from "@stll/property-testing";

import type { ProvisionReading } from "@/api/handlers/legislation/provision-text";
import {
  normalizeProvisionWording,
  provisionWordingChange,
  sameProvisionWording,
} from "@/api/handlers/legislation/provision-wording-change";

const PROVISION = printedAnchor({
  type: "paragraph",
  id: "par_1",
  anchorId: "par_1",
  inlines: [],
  plainText: "",
});

const NO_OTHER_GAPS: ProvisionReading["otherGaps"] = { around: [], beside: [] };

const reading = (
  text: string,
  governing: ProvisionReading["governing"] = [],
  gaps: ProvisionReading["body"]["gaps"] = [],
  otherGaps: ProvisionReading["otherGaps"] = NO_OTHER_GAPS,
): ProvisionReading => ({
  body: { text, gaps },
  otherGaps,
  anchor: PROVISION,
  provisionAnchor: PROVISION,
  governing,
  governingTruncated: false,
});

// Spaces a consolidation may typeset between the same two words.
const whitespace = fc
  .array(fc.constantFrom(" ", "\n", "\t", " ", " ", " "), {
    minLength: 1,
    maxLength: 4,
  })
  .map((parts) => parts.join(""));
const word = fc
  .array(fc.constantFrom("a", "ř", "§", "1", ".", ",", "Ž", "(", "b"), {
    minLength: 1,
    maxLength: 8,
  })
  .map((parts) => parts.join(""));
const words = fc.array(word, { minLength: 1, maxLength: 12 });

const typeset = (parts: readonly string[], gaps: readonly string[]) =>
  parts.map((part, index) => `${gaps[index] ?? " "}${part}`).join("") +
  (gaps.at(-1) ?? "");

describe("provision wording comparison", () => {
  test("the same words typeset with other spaces and line breaks read as one wording", async () => {
    await assertProperty(
      "the same words typeset with other spaces and line breaks read as one wording",
      fc.property(
        words,
        fc.array(whitespace, { minLength: 13, maxLength: 13 }),
        fc.array(whitespace, { minLength: 13, maxLength: 13 }),
        (parts, gaps, otherGaps) => {
          const one = typeset(parts, gaps);
          const other = typeset(parts, otherGaps);
          expect(sameProvisionWording(reading(one), reading(other))).toBeTrue();
        },
      ),
    );
  });

  test("a changed character always reads as another wording", async () => {
    await assertProperty(
      "a changed character always reads as another wording",
      fc.property(
        words,
        fc.nat(),
        fc.constantFrom("x", "9", ";", "é", "ů"),
        (parts, at, replacement) => {
          const text = parts.join(" ");
          const index = at % text.length;
          fc.pre(text[index] !== replacement && text[index] !== " ");
          const changed = `${text.slice(0, index)}${replacement}${text.slice(index + 1)}`;
          expect(changed).not.toBe(text);
          expect(
            sameProvisionWording(reading(text), reading(changed)),
          ).toBeFalse();
        },
      ),
    );
  });

  test("a removed space between two words is a change, not spacing", () => {
    expect(
      sameProvisionWording(
        reading("within thirty days"),
        reading("within thirtydays"),
      ),
    ).toBeFalse();
  });

  test("composed and decomposed letters are the same wording", () => {
    const composed = "Soud rozhodne o \u017ealob\u011b.";
    // The same letters, each written as a base letter and a combining caron.
    const decomposed = "Soud rozhodne o z\u030calobe\u030c.";
    expect(decomposed).not.toBe(composed);
    expect(
      sameProvisionWording(reading(composed), reading(decomposed)),
    ).toBeTrue();
  });

  test("normalizing a wording twice changes nothing more", async () => {
    await assertProperty(
      "normalizing a wording twice changes nothing more",
      fc.property(fc.string(), (text) => {
        const once = normalizeProvisionWording(text);
        expect(normalizeProvisionWording(once)).toBe(once);
      }),
    );
  });

  test("a changed lead-in changes a subdivision whose own words stayed", () => {
    const letter = "a) the buyer's consent,";
    expect(
      sameProvisionWording(
        reading(letter, [
          {
            anchor: "par_1-odst_1",
            position: "lead-in",
            body: { text: "It requires", gaps: [] },
          },
        ]),
        reading(letter, [
          {
            anchor: "par_1-odst_1",
            position: "lead-in",
            body: { text: "It no longer requires", gaps: [] },
          },
        ]),
      ),
    ).toBeFalse();
  });
});

describe("how a wording relates to the consolidation before it", () => {
  const current = reading("§ 240\nThe court shall rule.");

  test("the oldest consolidation on record makes no claim of change", () => {
    expect(provisionWordingChange(current, undefined)).toBe("earliest");
  });

  test("a consolidation without the provision before it means it was added", () => {
    expect(provisionWordingChange(current, { type: "absent", gaps: [] })).toBe(
      "added",
    );
  });

  test("an unreadable consolidation before it is neither a change nor no change", () => {
    expect(
      provisionWordingChange(current, {
        type: "unknown",
        gaps: [{ kind: "most-of-act", anchorId: "act" }],
      }),
    ).toBe("unknown");
    expect(provisionWordingChange(current, { type: "unavailable" })).toBe(
      "unknown",
    );
  });

  test("the same words before it mean the act was only consolidated again", () => {
    expect(
      provisionWordingChange(current, {
        type: "found",
        reading: reading("§ 240\n\nThe court  shall rule."),
      }),
    ).toBe("unchanged");
  });

  test("other words before it mean the provision changed", () => {
    expect(
      provisionWordingChange(current, {
        type: "found",
        reading: reading("§ 240\nThe court may rule."),
      }),
    ).toBe("changed");
  });

  describe("where words of the source are missing", () => {
    const rate = (before: string, after: string, signs = 1) => {
      const text = `${before}${OBJECT_SIGN.repeat(signs)}${after}`;
      return reading(
        text,
        [],
        Array.from({ length: signs }, (_, index) => ({
          kind: "formula" as const,
          at: before.length + index,
          anchorId: "par_1",
        })),
      );
    };
    const printed = reading("The rate is x / 2 of the wage.");
    const marked = rate("The rate is ", " of the wage.");

    test.each([
      {
        name: "equal words around the mark settle nothing",
        newer: marked,
        older: rate("The rate is ", " of the wage."),
        change: "unknown",
      },
      {
        name: "one wording prints what the other lacks",
        newer: printed,
        older: marked,
        change: "unknown",
      },
      {
        name: "the marks differ in number",
        newer: marked,
        older: rate("The rate is ", " of the wage.", 2),
        change: "unknown",
      },
      {
        name: "printed words around the mark changed",
        newer: marked,
        older: rate("The rate was ", " of the wage."),
        change: "changed",
      },
      ...(["most-of-act", "missing-in-source-part"] as const).flatMap(
        (kind) => {
          const text = "The rate is 5.";
          const around = reading(text, [], [], {
            around: [{ kind, anchorId: "above" }],
            beside: [],
          });
          return [
            {
              name: `equal words under a mark of the kind ${kind} in both`,
              newer: around,
              older: around,
              change: "unknown" as const,
            },
            {
              name: `equal words under a mark of the kind ${kind} in one`,
              newer: reading(text),
              older: around,
              change: "unknown" as const,
            },
          ];
        },
      ),
      {
        name: "most of the act missing in one, a picture in the other",
        newer: reading("The rate is 5.", [], [], {
          around: [{ kind: "most-of-act", anchorId: "act" }],
          beside: [],
        }),
        older: rate("The rate is ", "."),
        change: "unknown",
      },
      {
        name: "a gap elsewhere in the provision leaves the words compared",
        newer: reading("The rate is 5.", [], [], {
          around: [],
          beside: [{ kind: "picture", anchorId: "par_1-odst_2" }],
        }),
        older: reading("The rate is 5."),
        change: "unchanged",
      },
    ] as const)("$name", ({ change, newer, older }) => {
      expect(
        provisionWordingChange(newer, { type: "found", reading: older }),
      ).toBe(change);
    });
  });
});
