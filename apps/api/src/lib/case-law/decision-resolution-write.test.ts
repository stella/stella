import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { caseLawDecisionInputsFor } from "@/api/db/case-law-decision-trigger-inputs";
import { caseLawDecisions } from "@/api/db/schema";
import {
  citingChanged,
  groupChangesOf,
  holderChanged,
  identifiersChanged,
  regroupedRulings,
  versionChanged,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionState } from "@/api/lib/case-law/decision-resolution-write";
import { IDENTIFIER_RETYPES } from "@/api/lib/case-law/identifier-retypes";

const caseNumber = {
  type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  value: "21 Cdo 5/2019",
  normalizedValue: "21cdo/5/2019",
};
const ecli = {
  type: DECISION_IDENTIFIER_TYPES.ECLI,
  value: "ECLI:CZ:NS:2019:21.CDO.5.2019.1",
  normalizedValue: "ecli:cz:ns:2019:21.cdo.5.2019.1",
};

const stored = (
  change: Partial<Extract<DecisionResolutionState, { present: true }>> = {},
): DecisionResolutionState => ({
  present: true,
  holder: ["source", "21cdo/5/2019", "CZE", "cs", "2019-01-01"],
  version: ["false"],
  citing: ["CZE", "cs", "2019-01-01"],
  counted: ["source", "false", "false", "CZE", "2019-01-01"],
  retypeReads: [false],
  identifiers: [caseNumber, ecli],
  copies: [],
  citationKey: "21cdo/5/2019",
  languageGroupKey: "docket",
  language: "cs",
  isResolvable: true,
  country: "CZE",
  decisionDate: "2019-01-01",
  ...change,
});

const absent: DecisionResolutionState = { present: false };

const MIGRATIONS = path.join(import.meta.dir, "../../../drizzle");

/** The columns the newest definition of the statistics trigger fires on. */
const statisticsTriggerColumns = (): string[] => {
  const definition =
    /CREATE (?:OR REPLACE )?TRIGGER case_law_citation_stats_decision_update\s+BEFORE UPDATE OF ([\w\s,]+?) ON case_law_decisions/gu;
  const columns = readdirSync(MIGRATIONS)
    .toSorted(compareCodeUnit)
    .flatMap((migration) => {
      const file = path.join(MIGRATIONS, migration, "migration.sql");
      return existsSync(file)
        ? [...readFileSync(file, "utf-8").matchAll(definition)]
        : [];
    })
    .at(-1)?.[1];
  return (columns ?? "").split(",").map((column) => column.trim());
};

test("the counted inputs are the columns the statistics trigger fires on", () => {
  const counted = new Set(
    caseLawDecisionInputsFor("citation-statistics").map(
      ({ column }) => caseLawDecisions[column].name,
    ),
  );
  expect([...counted].toSorted(compareCodeUnit)).toEqual(
    statisticsTriggerColumns().toSorted(compareCodeUnit),
  );
});

describe("decision resolution diff", () => {
  test("a decision that arrives or leaves changes who holds", () => {
    expect(holderChanged(absent, stored())).toBe(true);
    expect(holderChanged(stored(), absent)).toBe(true);
    expect(holderChanged(absent, absent)).toBe(false);
    // Its own citations go with the row; nothing of it is left to cite.
    expect(citingChanged(stored(), absent)).toBe(false);
  });

  test("an unchanged row changes nothing", () => {
    expect(holderChanged(stored(), stored())).toBe(false);
    expect(citingChanged(stored(), stored())).toBe(false);
  });

  test("a canonical decision changes when it loses a copy, not when it gains one", () => {
    const linked = stored({ copies: ["copy"] });
    expect(holderChanged(linked, stored())).toBe(true);
    expect(holderChanged(stored(), linked)).toBe(false);
    expect(holderChanged(linked, linked)).toBe(false);
  });

  test("text gained or lost changes the version, not the holder", () => {
    const listed = stored({ version: ["true"] });
    expect(versionChanged(stored(), listed)).toBe(true);
    expect(versionChanged(listed, stored())).toBe(true);
    expect(holderChanged(stored(), listed)).toBe(false);
    expect(identifiersChanged(stored(), listed)).toBe(false);
    expect(citingChanged(stored(), listed)).toBe(false);
    expect(versionChanged(stored(), stored())).toBe(false);
    // A row that comes or goes is a holder change already.
    expect(versionChanged(absent, listed)).toBe(false);
  });

  test("a group is regrouped when a second row of one language comes or goes", () => {
    const regrouped = (
      before: DecisionResolutionState,
      after: DecisionResolutionState,
      rowsAfter: Record<string, number>,
    ) =>
      regroupedRulings(
        groupChangesOf([{ before, after }]),
        new Map([["docket", new Map(Object.entries(rowsAfter))]]),
      );
    expect(regrouped(absent, stored(), { cs: 2, fr: 1 })).toEqual(["docket"]);
    expect(regrouped(stored(), absent, { cs: 1, fr: 1 })).toEqual(["docket"]);
    // A first row of a language, or a third, changes nothing.
    expect(regrouped(absent, stored(), { cs: 1, fr: 1 })).toEqual([]);
    expect(regrouped(absent, stored(), { cs: 3 })).toEqual([]);
    // A removal leaves the row and takes its ruling out of the count.
    const removed = stored({ isResolvable: false });
    expect(regrouped(stored(), removed, { cs: 1, fr: 1 })).toEqual(["docket"]);
    expect(regrouped(removed, absent, { cs: 1, fr: 1 })).toEqual([]);
    // Two rulings one write stores together form the group: nothing links
    // to either yet. The last two leaving it is a change.
    const pair = (
      before: DecisionResolutionState,
      after: DecisionResolutionState,
    ) =>
      groupChangesOf([
        { before, after },
        { before, after },
      ]);
    expect(
      regroupedRulings(
        pair(absent, stored()),
        new Map([["docket", new Map([["cs", 2]])]]),
      ),
    ).toEqual([]);
    expect(regroupedRulings(pair(stored(), removed), new Map())).toEqual([
      "docket",
    ]);
    // Nor does one where another language already showed it.
    expect(regrouped(absent, stored(), { cs: 2, fr: 2 })).toEqual([]);
    expect(regrouped(stored({ language: "fr" }), stored(), { cs: 2 })).toEqual([
      "docket",
    ]);
    expect(groupChangesOf([{ before: stored(), after: stored() }]).size).toBe(
      0,
    );
    expect(
      groupChangesOf([
        { before: absent, after: stored({ languageGroupKey: null }) },
      ]).size,
    ).toBe(0);
  });

  test("holder and citing inputs are told apart", () => {
    const court = stored({
      holder: ["source", "21cdo/5/2019", "CZE", "cs", "2020-01-01"],
    });
    expect(holderChanged(stored(), court)).toBe(true);
    expect(citingChanged(stored(), court)).toBe(false);
    const citing = stored({ citing: ["SVK", "cs", "2019-01-01"] });
    expect(citingChanged(stored(), citing)).toBe(true);
    expect(holderChanged(stored(), citing)).toBe(false);
  });

  test("a new spelling moves an ECLI holder, not another identity", () => {
    // The resolver reads an ECLI's stated spelling for its sheet; it reads
    // every other identity by its normalized value only.
    expect(
      holderChanged(
        stored(),
        stored({
          identifiers: [{ ...caseNumber, value: "21 Cdo 5 / 2019" }, ecli],
        }),
      ),
    ).toBe(false);
    expect(
      holderChanged(
        stored(),
        stored({
          identifiers: [
            caseNumber,
            { ...ecli, value: "ECLI:CZ:NS:2019:21.Cdo.5.2019.1" },
          ],
        }),
      ),
    ).toBe(true);
    expect(holderChanged(stored(), stored({ identifiers: [caseNumber] }))).toBe(
      true,
    );
  });

  test("recording the docket a decision answers under by its citation key moves nobody", () => {
    const keyedOnly = stored({ identifiers: [ecli] });
    expect(holderChanged(keyedOnly, stored())).toBe(false);
    expect(holderChanged(stored(), keyedOnly)).toBe(false);
    // The stated identifier still arrives: it may answer a citation left
    // unmatched, and an arrival contests no resolved edge.
    expect(identifiersChanged(keyedOnly, stored())).toBe(true);
    expect(identifiersChanged(stored(), stored())).toBe(false);
    // In either year form: the resolver compares match keys.
    expect(
      holderChanged(
        keyedOnly,
        stored({
          identifiers: [{ ...caseNumber, normalizedValue: "21cdo/5/19" }, ecli],
        }),
      ),
    ).toBe(false);
    // Another docket is a new identity.
    expect(
      holderChanged(
        keyedOnly,
        stored({
          identifiers: [
            { ...caseNumber, normalizedValue: "21cdo/6/2019" },
            ecli,
          ],
        }),
      ),
    ).toBe(true);
  });

  test("a retype reading the case-number rows keeps the key from standing in for one", () => {
    // A holder whose source still stores another type as dockets: each of
    // its case-number rows also answers that type, which its key does not.
    const retypedReads = IDENTIFIER_RETYPES.map(
      ({ from }) => from === DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    );
    expect(retypedReads).toContain(true);
    const retyped = (
      identifiers: readonly (typeof caseNumber | typeof ecli)[],
    ) => stored({ identifiers, retypeReads: retypedReads });
    expect(holderChanged(retyped([caseNumber, ecli]), retyped([ecli]))).toBe(
      true,
    );
    expect(holderChanged(retyped([ecli]), retyped([caseNumber, ecli]))).toBe(
      true,
    );
    expect(
      holderChanged(retyped([caseNumber, ecli]), retyped([caseNumber, ecli])),
    ).toBe(false);
  });

  test("a citing change reopens nothing for a jurisdiction that keeps no graph citations", () => {
    const usa = (date: string) =>
      stored({ country: "USA", citing: ["USA", "en", date] });
    expect(citingChanged(usa("2024-03-01"), usa("2024-03-02"))).toBe(false);
    // Moving into or out of a graph jurisdiction still reopens them.
    expect(
      citingChanged(
        usa("2024-03-01"),
        stored({ citing: ["CZE", "en", "2024-03-01"] }),
      ),
    ).toBe(true);
  });

  test("a parser version crossing a retype moves the holder", () => {
    expect(holderChanged(stored(), stored({ retypeReads: [true] }))).toBe(true);
  });
});
