import { expect, test } from "bun:test";
import fc from "fast-check";

import type { RemedyUnlinkedReason } from "@stll/api-contract/case-law-reviews";
import { assertProperty } from "@stll/property-testing";

import {
  decidingRulingOf,
  type DocketAct,
  mayBeDecidingRuling,
} from "./eu-deciding-ruling";

/** An act whose title prints its docket with no form beside it. */
const act = (
  celex: string,
  codes: readonly string[] | null,
  rest: Partial<DocketAct> = {},
): DocketAct => ({
  id: `id-${celex}`,
  celex,
  withheld: false,
  procedureType: codes === null ? null : codes.map((code) => ({ code })),
  caseIdentifier: [],
  noticeTitle: ["Order of the Court.#Case C-180/16 P."],
  ...rest,
});
const linked = (celex: string) => ({
  type: "linked" as const,
  decisionId: `id-${celex}`,
});
const unlinked = (reason: RemedyUnlinkedReason) => ({
  type: "unlinked" as const,
  reason,
});

const JUDGMENT = "62016CJ0180";
const ORDER = "62016CO0180";
const DECIDED = ["ANNU", "SANC", "PVOI=RF"];

test("an order beside the ruling is never the ruling", () => {
  const ancillary: readonly DocketAct[] = [
    // The rectification order as recorded.
    act(ORDER, ["ANNU", "SANC", "PVOI", "RECT"]),
    act(ORDER, ["PVOI", "REVI=RI"]),
    act(ORDER, ["PVOI", "OMST=RF"]),
    // The own docket's form excludes an order whatever result it records,
    // and whichever of the two fields prints it.
    ...["P-DEP", "P(R)", "P (I)", "P-REC", "P-REV", "P-INT", "P TO"].flatMap(
      (form) => [
        act(ORDER, ["PVOI=RF"], { caseIdentifier: [`Case C-180/16 ${form}`] }),
        act(ORDER, ["PVOI=RF"], {
          caseIdentifier: [],
          noticeTitle: [`Order of the Court.#Case C-180/16 ${form}.`],
        }),
      ],
    ),
  ];
  for (const order of ancillary) {
    expect({ order, read: decidingRulingOf([order]) }).toEqual({
      order,
      read: unlinked("deciding_ruling_absent"),
    });
    expect(decidingRulingOf([order, act(JUDGMENT, DECIDED)])).toEqual(
      linked(JUDGMENT),
    );
  }
});

test("a judgment decides its case by its codes, an order only with a recorded result", () => {
  expect(decidingRulingOf([act(JUDGMENT, ["PREJ"])])).toEqual(linked(JUDGMENT));
  expect(decidingRulingOf([act(ORDER, ["PVOI=RI", "FONC"])])).toEqual(
    linked(ORDER),
  );
  // Either field states the order's designation, alone or among others.
  for (const labels of [
    { caseIdentifier: ["C-180/16 P"], noticeTitle: [] },
    { caseIdentifier: [], noticeTitle: ["Case C-180/16 P."] },
    {
      caseIdentifier: [],
      noticeTitle: ["Order.#Joined Cases C-179/16 P and C-180/16 P."],
    },
    {
      caseIdentifier: ["C-180/16 P"],
      noticeTitle: ["Order on an appeal in Case C-180/16 P"],
    },
  ]) {
    expect(decidingRulingOf([act(ORDER, ["PVOI=RF"], labels)])).toEqual(
      linked(ORDER),
    );
  }
  // The label of a judgment says nothing: C-100/20 REC is the judgment.
  expect(
    decidingRulingOf([
      act("62020CJ0100", ["PREJ"], { caseIdentifier: ["Case C-100/20 REC"] }),
    ]),
  ).toEqual(linked("62020CJ0100"));
  for (const unidentified of [
    // An order may expedite the case or admit an intervener.
    act(ORDER, ["PREJ"]),
    act(ORDER, ["PVOI"]),
    act(ORDER, ["PVOI=XX"]),
    act(ORDER, ["PVOI=RF", "TAXE"]),
    act(ORDER, []),
    act(ORDER, null),
    // No designation that could print a form was read: none is stated, the
    // title marks no end of its subject, or it names other dockets only.
    act(ORDER, ["PVOI=RF"], { caseIdentifier: [], noticeTitle: [] }),
    act(ORDER, ["PVOI=RF"], {
      caseIdentifier: [],
      noticeTitle: ["Order on costs in Case C-180/16 P-DEP"],
    }),
    act(ORDER, ["PVOI=RF"], {
      caseIdentifier: ["Case C-181/16 P"],
      noticeTitle: ["Order of the Court.#Case T-180/16."],
    }),
    act(JUDGMENT, ["PREJ", "TAXE"]),
    act(JUDGMENT, []),
    act(JUDGMENT, null),
  ]) {
    expect({ unidentified, read: decidingRulingOf([unidentified]) }).toEqual({
      unidentified,
      read: unlinked("deciding_ruling_unidentified"),
    });
  }
});

test("a judgment held back keeps the remedy unlinked, even beside an order with a result", () => {
  const order = act(ORDER, ["PVOI=RF"]);
  expect(
    decidingRulingOf([act(JUDGMENT, DECIDED, { withheld: true }), order]),
  ).toEqual(unlinked("deciding_ruling_withheld"));
  expect(decidingRulingOf([act(JUDGMENT, null), order])).toEqual(
    unlinked("deciding_ruling_unidentified"),
  );
  expect(decidingRulingOf([act(JUDGMENT, DECIDED), order])).toEqual(
    unlinked("several_deciding_rulings"),
  );
  expect(decidingRulingOf([])).toEqual(unlinked("deciding_ruling_absent"));
});

test("a ruling may be the one a remedy is against unless its record shows it beside the ruling", () => {
  const metadataOf = ({ id: _id, withheld: _withheld, ...facts }: DocketAct) =>
    facts;
  for (const possible of [
    act(JUDGMENT, DECIDED),
    act(JUDGMENT, null),
    act(ORDER, ["PVOI=RF"]),
    act(ORDER, ["PREJ"]),
  ]) {
    expect(mayBeDecidingRuling(metadataOf(possible))).toBe(true);
  }
  // A record that states only its number is one whose notice was not read.
  expect(mayBeDecidingRuling({ celex: JUDGMENT })).toBe(true);
  for (const beside of [
    act(ORDER, ["PVOI", "RECT"]),
    act(ORDER, ["PVOI=RF"], { noticeTitle: ["Case C-180/16 P-DEP"] }),
    // A numbered act, an opinion, a corrigendum, another court's judgment.
    act("62016CO0180(01)", ["PVOI=RF"]),
    act("62016CC0180", ["PVOI=RF"]),
    act("62016CJ0180R(01)", ["PVOI=RF"]),
    act("62016TJ0180", ["PVOI=RF"]),
  ]) {
    expect(mayBeDecidingRuling(metadataOf(beside))).toBe(false);
  }
  for (const unread of [null, {}, { celex: 1 }, { celex: "invalid" }]) {
    expect(mayBeDecidingRuling(unread)).toBe(false);
  }
});

test("versions of one ruling are one ruling, read where its notice was", () => {
  const version = (id: string, rest: Partial<DocketAct> = {}) =>
    act(JUDGMENT, DECIDED, { id, ...rest });
  expect(
    decidingRulingOf([
      version("c", { withheld: true }),
      version("b"),
      version("a", { procedureType: null }),
    ]),
  ).toEqual({ type: "linked", decisionId: "a" });
  // Versions whose notices disagree identify nothing.
  expect(
    decidingRulingOf([
      version("a"),
      version("b", { procedureType: [{ code: "RECT" }] }),
    ]),
  ).toEqual(unlinked("deciding_ruling_unidentified"));
});

test("generated: a remedy links only a published act whose own codes decide the case, whatever order its docket is read in", () => {
  const labels = fc.array(fc.constantFrom("C-180/16 P", "C-180/16 P-DEP"), {
    maxLength: 1,
  });
  const acts = fc.array(
    fc.record({
      id: fc.uuid(),
      celex: fc.constantFrom(JUDGMENT, ORDER),
      withheld: fc.boolean(),
      procedureType: fc.option(
        fc.array(
          fc.record({
            code: fc.constantFrom("PVOI", "PVOI=RF", "PREJ", "RECT", "TAXE"),
          }),
          { maxLength: 3 },
        ),
      ),
      caseIdentifier: labels,
      noticeTitle: labels,
    }),
    { maxLength: 4 },
  );
  assertProperty(
    "generated: a remedy links only a published act whose own codes decide the case, whatever order its docket is read in",
    fc.property(acts, (docket) => {
      const read = decidingRulingOf(docket);
      expect(decidingRulingOf(docket.toReversed())).toEqual(read);
      if (read.type === "unlinked") {
        return;
      }
      const target = docket.find(({ id }) => id === read.decisionId);
      expect(target?.withheld).toBe(false);
      for (const version of docket) {
        const { celex, withheld, procedureType } = version;
        if (celex !== target?.celex || withheld || procedureType === null) {
          continue;
        }
        const codes = procedureType.map(({ code }) => code);
        expect(codes).not.toBeEmpty();
        expect(codes).not.toContain("RECT");
        expect(codes).not.toContain("TAXE");
        if (celex === ORDER) {
          expect(codes).toContain("PVOI=RF");
          const printed = [...version.caseIdentifier, ...version.noticeTitle];
          expect(printed).not.toBeEmpty();
          expect(printed).not.toContain("C-180/16 P-DEP");
        }
      }
    }),
    { numRuns: 2000 },
  );
});
