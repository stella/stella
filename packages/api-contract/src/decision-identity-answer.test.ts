import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { DecisionTypeKind } from "./case-law-decision-types";
import { DECISION_DOCKET_GRAMMARS } from "./decision-docket-grammar";
import {
  DECISION_IDENTITY_READ,
  decisionIdentityAnswer,
  type DecisionIdentityResolution,
  parseDecisionQuery,
  resolveDecisionIdentity,
} from "./decision-query-intent";

const docketOf = (entry: string, jurisdiction: "CZE" | "EU") => {
  const intent = parseDecisionQuery(entry, {
    grammar: DECISION_DOCKET_GRAMMARS[jurisdiction],
  });
  return intent.type === "identifier" && intent.kind === "docket"
    ? intent
    : panic(`Not a docket: ${entry}`);
};

const hit = (
  id: string,
  caseNumber: string,
  kind: DecisionTypeKind | null,
) => ({
  id,
  caseNumber,
  ecli: null,
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: caseNumber },
  ],
  decisionTypeKind: kind,
});

const complete = {
  exactIdentityRead: DECISION_IDENTITY_READ.COMPLETE,
} as const;

describe("a docket narrowed to the kind its citation names", () => {
  const opinion = hit("opinion", "C-131/12", "opinion");
  const judgment = hit("judgment", "C-131/12", "judgment");
  const order = hit("order", "C-131/12", "order");
  const bare = docketOf("C-131/12", "EU");

  test("with no kind stated, the Advocate General's opinion is never the answer", () => {
    expect(
      resolveDecisionIdentity(bare, [opinion, judgment], complete),
    ).toEqual({
      status: "unique",
      decision: judgment,
      basis: "kind",
    });
  });

  test.each([null, "other"] as const)(
    "a decision whose type reads as %p may be the kind stated",
    (kind) => {
      const unnamed = hit("unnamed", "C-131/12", kind);
      expect(
        resolveDecisionIdentity(bare, [judgment, unnamed], {
          ...complete,
          statedKind: "judgment",
        }),
      ).toEqual({
        status: "ambiguous",
        candidates: [judgment, unnamed],
        reason: "several",
      });
    },
  );

  test("a stated kind selects that kind", () => {
    expect(
      resolveDecisionIdentity(bare, [opinion, judgment], {
        ...complete,
        statedKind: "opinion",
      }),
    ).toEqual({ status: "unique", decision: opinion, basis: "kind" });
  });

  test("several court decisions under the number stay a choice", () => {
    expect(
      resolveDecisionIdentity(bare, [opinion, judgment, order], complete),
    ).toEqual({
      status: "ambiguous",
      candidates: [judgment, order],
      reason: "several",
    });
  });

  test("a number held only as a kind cited by name says what it holds", () => {
    expect(resolveDecisionIdentity(bare, [opinion], complete)).toEqual({
      status: "other_kind_held",
      held: [opinion],
    });
    // `Arrêts du 8 novembre 2022 … C-898/19` where only the opinion is held.
    expect(
      resolveDecisionIdentity(bare, [opinion], {
        ...complete,
        statedKind: "judgment",
      }),
    ).toEqual({ status: "other_kind_held", held: [opinion] });
    // The opinion cited where only the judgment is held.
    expect(
      resolveDecisionIdentity(bare, [judgment], {
        ...complete,
        statedKind: "opinion",
      }),
    ).toEqual({ status: "other_kind_held", held: [judgment] });
  });

  test("a court decision of another kind than stated is still the court's decision", () => {
    // `rozsudky z 8. septembra 2011, Abdallah, C-144/11`: the order of that
    // day, called a judgment.
    expect(
      resolveDecisionIdentity(bare, [order], {
        ...complete,
        statedKind: "judgment",
      }),
    ).toEqual({ status: "unique", decision: order, basis: "identifier" });
    // The opinion is still never the answer for the court's decision.
    expect(
      resolveDecisionIdentity(bare, [opinion, order], {
        ...complete,
        statedKind: "judgment",
      }),
    ).toEqual({ status: "unique", decision: order, basis: "kind" });
    expect(
      resolveDecisionIdentity(bare, [judgment, order], {
        ...complete,
        statedKind: "resolution",
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: [judgment, order],
      reason: "several",
    });
  });

  test("a stated kind the file holds still selects it among several", () => {
    expect(
      resolveDecisionIdentity(bare, [opinion, judgment, order], {
        ...complete,
        statedKind: "order",
      }),
    ).toEqual({ status: "unique", decision: order, basis: "kind" });
  });

  test("a decision of unknown kind is never dropped for its kind", () => {
    const unknown = hit("unknown", "C-131/12", null);
    expect(resolveDecisionIdentity(bare, [opinion, unknown], complete)).toEqual(
      {
        status: "unique",
        decision: unknown,
        basis: "kind",
      },
    );
    // A stated kind cannot rule it out either: its kind is unrecorded, not
    // another one.
    expect(
      resolveDecisionIdentity(bare, [unknown], {
        ...complete,
        statedKind: "judgment",
      }),
    ).toEqual({ status: "unique", decision: unknown, basis: "identifier" });
    expect(
      resolveDecisionIdentity(bare, [opinion, unknown], {
        ...complete,
        statedKind: "order",
      }),
    ).toEqual({ status: "unique", decision: unknown, basis: "kind" });
  });

  test("a court's own opinion is its decision where none is cited by name", () => {
    const plenary = hit("plenary", "Cpjn 23/2016", "opinion");
    const answered = resolveDecisionIdentity(
      docketOf("Cpjn 23/2016", "CZE"),
      [plenary],
      complete,
    );
    expect(answered.status).not.toBe("other_kind_held");
    expect(
      decisionIdentityAnswer(answered, {
        constrained: false,
        identifier: docketOf("Cpjn 23/2016", "CZE"),
      }),
    ).toEqual({ type: "decision", decision: plenary, match: "only_held" });
  });

  test("the one decision of the kind named in a file holding others is never the case's only one", () => {
    const answered = resolveDecisionIdentity(bare, [judgment, order], {
      ...complete,
      statedKind: "judgment",
    });
    expect(
      decisionIdentityAnswer(answered, {
        constrained: false,
        identifier: bare,
      }),
    ).toEqual({ type: "decision", decision: judgment, match: "only_of_kind" });
  });

  test("a file cut past its exact holders is cut for a bare number, not for a sheet", () => {
    const fileCut = {
      exactIdentityRead: DECISION_IDENTITY_READ.FILE_TRUNCATED,
    } as const;
    expect(
      resolveDecisionIdentity(bare, [judgment], {
        ...fileCut,
        statedKind: "judgment",
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: [judgment],
      reason: "candidate_limit",
    });
    const onSheet = docketOf("3 Afs 41/2008 - 98", "CZE");
    const sheeted = hit("sheeted", "3 Afs 41/2008 - 98", "judgment");
    expect(
      resolveDecisionIdentity(onSheet, [sheeted], fileCut).status,
    ).not.toBe("ambiguous");
  });

  test("a read cut short offers what it read of the kind named", () => {
    expect(
      resolveDecisionIdentity(bare, [opinion, judgment], {
        exactIdentityRead: DECISION_IDENTITY_READ.TRUNCATED,
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: [judgment],
      reason: "candidate_limit",
    });
  });
});

describe("the answer a resolution gives a reader", () => {
  const a = { id: "a" };
  const b = { id: "b" };
  type Hit = typeof a;
  const caseOnly = docketOf("3 Afs 41/2008", "CZE");
  const onSheet = docketOf("3 Afs 41/2008 - 98", "CZE");
  const options = [
    { constrained: false, identifier: caseOnly },
    { constrained: true, identifier: caseOnly },
    { constrained: false, identifier: onSheet },
    { constrained: true, identifier: onSheet },
  ] as const;
  const held = { type: "decision", decision: a, match: "only_held" } as const;
  const exact = { type: "decision", decision: a, match: "exact" } as const;
  const none = { type: "none", read: DECISION_IDENTITY_READ.COMPLETE } as const;
  const answers = (resolution: DecisionIdentityResolution<Hit>) =>
    options.map((option) => decisionIdentityAnswer(resolution, option));

  test("one decision is it, whatever the reader named", () => {
    for (const resolution of [
      { status: "unique", decision: a, basis: "docket" },
      {
        status: "incomplete_identifier",
        decision: a,
        missing: ["sheet"],
        basis: "docket",
      },
    ] as const) {
      expect(answers(resolution)).toEqual([held, held, exact, exact]);
    }
  });

  test("one decision of the kind named is that, never the case's only one", () => {
    const ofKind = {
      type: "decision",
      decision: a,
      match: "only_of_kind",
    } as const;
    for (const resolution of [
      { status: "unique", decision: a, basis: "kind" },
      {
        status: "incomplete_identifier",
        decision: a,
        missing: ["sheet"],
        basis: "kind",
      },
    ] as const) {
      expect(answers(resolution)).toEqual([ofKind, ofKind, ofKind, ofKind]);
    }
  });

  test("an identifier of one decision names it exactly", () => {
    const ecli = parseDecisionQuery("ECLI:CZ:NS:2020:22.CDO.1000.2020.1");
    if (ecli.type !== "identifier") {
      panic("Not an identifier");
    }
    expect(
      decisionIdentityAnswer(
        { status: "unique", decision: a, basis: "identifier" },
        { constrained: false, identifier: ecli },
      ),
    ).toEqual(exact);
  });

  test("nothing and another kind are never a decision", () => {
    for (const answer of answers({ status: "none" })) {
      expect(answer).toEqual(none);
    }
    for (const answer of answers({ status: "other_kind_held", held: [a] })) {
      expect(answer).toEqual({ type: "other_kind", held: [a] });
    }
  });

  test("a lone candidate is admitted only by the sheet printed or the court named", () => {
    const lone = (reason: "selector_unmatched" | "court_unnamed" | "several") =>
      answers({ status: "ambiguous", candidates: [a], reason });
    // Order: neither, court, sheet, both.
    const unchecked = {
      type: "decision",
      decision: a,
      match: "sheet_unchecked",
    } as const;
    expect(lone("selector_unmatched")).toEqual([
      none,
      none,
      unchecked,
      unchecked,
    ]);
    const offered = {
      type: "candidates",
      candidates: [a],
      reason: "court_unnamed",
    } as const;
    expect(lone("court_unnamed")).toEqual([offered, held, offered, exact]);
    for (const answer of lone("several")) {
      expect(answer).toEqual({
        type: "candidates",
        candidates: [a],
        reason: "several",
      });
    }
  });

  test("several candidates are never picked among", () => {
    for (const reason of [
      "several",
      "court_unnamed",
      "candidate_limit",
    ] as const) {
      for (const answer of answers({
        status: "ambiguous",
        candidates: [a, b],
        reason,
      })) {
        expect(answer).toEqual({
          type: "candidates",
          candidates: [a, b],
          reason,
        });
      }
    }
    for (const answer of answers({
      status: "ambiguous",
      candidates: [a, b],
      reason: "selector_unmatched",
    })) {
      expect(answer).toEqual(none);
    }
  });

  test("a cut read that offers nothing is not a complete absence", () => {
    for (const answer of answers({
      status: "ambiguous",
      candidates: [],
      reason: "candidate_limit",
    })) {
      expect(answer).toEqual({
        type: "none",
        read: DECISION_IDENTITY_READ.TRUNCATED,
      });
    }
  });
});
