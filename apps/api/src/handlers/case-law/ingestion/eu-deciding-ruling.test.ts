import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  decidingRulingOf,
  type DocketAct,
  type UnlinkedReason,
} from "./eu-deciding-ruling";

const act = (
  celex: string,
  codes: readonly string[] | null,
  rest: Partial<DocketAct> = {},
): DocketAct => ({
  id: `id-${celex}`,
  celex,
  withheld: false,
  procedureType: codes === null ? null : codes.map((code) => ({ code })),
  caseIdentifier: null,
  ...rest,
});
const linked = (celex: string) => ({
  type: "linked" as const,
  decisionId: `id-${celex}`,
});
const unlinked = (reason: UnlinkedReason) => ({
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
    // The own docket's form excludes an order whatever result it records.
    ...["P-DEP", "P(R)", "P (I)", "P-REC", "P-REV", "P-INT", "P TO"].map(
      (form) =>
        act(ORDER, ["PVOI=RF"], { caseIdentifier: [`Case C-180/16 ${form}`] }),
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
      caseIdentifier: fc.option(
        fc.array(fc.constantFrom("C-180/16 P", "C-180/16 P-DEP"), {
          maxLength: 1,
        }),
      ),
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
      for (const { celex, withheld, procedureType, caseIdentifier } of docket) {
        if (celex !== target?.celex || withheld || procedureType === null) {
          continue;
        }
        const codes = procedureType.map(({ code }) => code);
        expect(codes).not.toBeEmpty();
        expect(codes).not.toContain("RECT");
        expect(codes).not.toContain("TAXE");
        if (celex === ORDER) {
          expect(codes).toContain("PVOI=RF");
          expect(caseIdentifier ?? []).not.toContain("C-180/16 P-DEP");
        }
      }
    }),
    { numRuns: 2000 },
  );
});
