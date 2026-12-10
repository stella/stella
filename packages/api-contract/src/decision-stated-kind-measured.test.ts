import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { DecisionTypeKind } from "./case-law-decision-types";
import { DECISION_DOCKET_GRAMMARS } from "./decision-docket-grammar";
import {
  DECISION_IDENTITY_READ,
  parseDecisionQuery,
  resolveDecisionIdentity,
} from "./decision-query-intent";
import { statedDecisionKindBefore } from "./decision-stated-kind";

/**
 * Citations as decisions in the corpus write them, each a number the corpus
 * holds only one decision under, of another kind than the words before the
 * number state (party names replaced). What the stated kind does to each.
 */
const resolved = (
  before: string,
  docket: string,
  jurisdiction: "CZE" | "EU" | "POL",
  heldKind: DecisionTypeKind,
) => {
  const intent = parseDecisionQuery(docket, {
    grammar: DECISION_DOCKET_GRAMMARS[jurisdiction],
  });
  if (intent.type !== "identifier" || intent.kind !== "docket") {
    return panic(`Not a docket: ${docket}`);
  }
  const held = {
    id: "held",
    caseNumber: docket,
    ecli: null,
    identifiers: [
      { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: docket },
    ],
    decisionTypeKind: heldKind,
  };
  return resolveDecisionIdentity(intent, [held], {
    exactIdentityRead: DECISION_IDENTITY_READ.COMPLETE,
    statedKind: statedDecisionKindBefore(before),
  }).status;
};

describe("a kind word the held decision contradicts", () => {
  test("the author's word for the decision of the stated day links it", () => {
    // Each states the held decision's own date.
    expect(
      resolved(
        "a dále např. rozsudky ze dne 19. 1. 2023, sp. zn.",
        "30 Cdo 3470/2022",
        "CZE",
        "order",
      ),
    ).toBe("unique");
    expect(
      resolved(
        "( wyrok Sądu Najwyższego z dnia 17 czerwca 2005 r.",
        "III CZP 29/05",
        "POL",
        "resolution",
      ),
    ).toBe("unique");
    expect(
      resolved(
        "Jak słusznie wskazał Sąd Najwyższy w wyroku z dnia 5 lipca 2006 r.,",
        "III CZP 38/06",
        "POL",
        "resolution",
      ),
    ).toBe("unique");
    expect(
      resolved(
        "(pozri v tomto zmysle rozsudky z 8. septembra 2011, Beta,",
        "C-144/11",
        "EU",
        "order",
      ),
    ).toBe("unique");
  });

  test("a kind word belongs to its own citation, not the next one", () => {
    const before = [
      "a dále např. rozsudky ze dne 19. 1. 2023, sp. zn. 30 Cdo 3470/2022,",
      "nebo ze dne 9. 8. 2023, sp. zn.",
    ].join(" ");
    expect(statedDecisionKindBefore(before)).toBeNull();
    // `auto` and `despacho` are not read, so the window used to reach the
    // previous citation's `sentencia` / `acórdão`.
    for (const text of [
      "sentencia Alpha (C‑268/13, EU:C:2014:2271), apartado 22. Véase, también, el auto Beta (",
      "e acórdão Alpha (C‑268/13, EU:C:2014:2271, n.o 22). V., igualmente, despacho Beta (",
    ]) {
      expect(statedDecisionKindBefore(text)).toBeNull();
      expect(resolved(text, "C-144/11", "EU", "order")).toBe("unique");
    }
    expect(
      statedDecisionKindBefore("(por. wyroki SN w sprawie I CSK 4/07,"),
    ).toBeNull();
  });

  test("a judgment cited where only the opinion is held is not the opinion", () => {
    const before = "Arrêts du 8 novembre 2022, Gamma/Commission (C‑885/19 P et";
    expect(statedDecisionKindBefore(before)).toBe("judgment");
    expect(resolved(before, "C-898/19", "EU", "opinion")).toBe(
      "other_kind_held",
    );
  });

  test("another decision of the case, cited by its date, links the held one until dates are read", () => {
    // Known: each states a date other than the held decision's, so it cites
    // a decision of the case the corpus does not hold. The kind word alone
    // cannot tell this from the author's word for the held decision above;
    // the stated date can.
    expect(
      resolved(
        "uvést rozsudek Nejvyššího soudu ze dne 9. června 2021, sp. zn.",
        "25 Cdo 3470/2019",
        "CZE",
        "order",
      ),
    ).toBe("unique");
    expect(
      resolved(
        "(wyrok Sądu Najwyższego z dnia 11 grudnia 2019 r.,",
        "V CSK 382/18",
        "POL",
        "order",
      ),
    ).toBe("unique");
    expect(
      resolved(
        "(wyroki z 9 maja 2018 r., III UK 67/17, niepubl.; z 18 lipca 2018 r.,",
        "III UK 108/17",
        "POL",
        "order",
      ),
    ).toBe("unique");
  });
});
