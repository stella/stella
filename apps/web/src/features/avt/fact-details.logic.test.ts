import { describe, expect, test } from "bun:test";

import { factId } from "@/features/avt/avt.test-fixtures";
import {
  orderHeldFirst,
  UNDESCRIBED_FACT,
  withFactDetailChanges,
  withFactDetails,
} from "@/features/avt/fact-details.logic";
import type { FactDetails } from "@/features/avt/types";

const details = {
  occurredOn: "2021-07-01",
  occurredOnPrecision: "month",
  evidenceKind: "Bank record",
  medium: "Scanned",
  confidence: "medium",
  interpretationNote: null,
  scoring: "included",
} as const satisfies FactDetails;

const item = (suffix: number, factDetails: FactDetails | null) => ({
  id: factId(suffix),
  name: `Fact ${String(suffix)}`,
  factDetails,
});

describe("fact detail saves", () => {
  test("show the edited detail and keep the others", () => {
    expect(withFactDetailChanges(details, { scoring: "held" })).toEqual({
      ...details,
      scoring: "held",
    });
  });

  test("describe a fact nobody has described yet", () => {
    expect(withFactDetailChanges(null, { confidence: "low" })).toEqual({
      ...UNDESCRIBED_FACT,
      confidence: "low",
    });
  });

  test("replace only the saved fact's detail in the cached pages", () => {
    const pages = [{ items: [item(1, null), item(2, details)] }];

    const next = withFactDetails(pages, factId(1), details);

    expect(next.at(0)?.items.at(0)?.factDetails).toEqual(details);
    expect(next.at(0)?.items.at(1)).toBe(pages.at(0)?.items.at(1));
  });
});

describe("anchor fact order", () => {
  test("puts held facts first and keeps list order otherwise", () => {
    const held = { ...details, scoring: "held" as const };
    const facts = [item(1, details), item(2, held), item(3, null)];

    expect(orderHeldFirst(facts).map((fact) => fact.name)).toEqual([
      "Fact 2",
      "Fact 1",
      "Fact 3",
    ]);
  });
});
