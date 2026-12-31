/**
 * Census of stored decision types against the canonical-kind table.
 *
 * `decision-type-inventory.json` lists, per jurisdiction, every decision type
 * the corpus index holds (regenerated from the engine) and every type an
 * adapter's closed vocabulary can state before it is first stored. The facet
 * and its filter read a stored type only through `readDecisionType`, so a
 * type the table does not name is a bucket that falls into `other` unexplained.
 * This suite holds the inventory and the table in step in both directions,
 * over every jurisdiction a registered source writes.
 *
 * Docket numbers stored as a type and joined lists (`nález,nález`) are read
 * safely, but they are an adapter's defect, not a mapping: they are reported
 * in their own buckets and pinned below, so a new one fails here until its
 * adapter is fixed or it is acknowledged. Each kind's label in every locale is
 * held by the web's own test over the same kind list.
 */

import { expect, test } from "bun:test";

import {
  DECISION_TYPE_KIND_OTHER,
  DECISION_TYPE_KINDS,
} from "@stll/api-contract/case-law-decision-types";
import {
  ADAPTER_MANIFESTS,
  IMPORT_SOURCE_MANIFESTS,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { HU_DECISION_TYPES } from "@stll/case-law-parsers/hu-bhgy";

import {
  CZ_UOHS_PRINTED_DECISION_TYPES,
  czUohsPrintedDecisionType,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import inventory from "@/api/lib/case-law/decision-type-inventory.json" with { type: "json" };
import { decisionTypeKey } from "@/api/lib/case-law/decision-type-key";
import {
  DECISION_TYPE_KIND_KEY_BUDGET,
  decisionTypeKeysOf,
  decisionTypeKind,
  decisionTypeKindsByKey,
  JURISDICTION_DECISION_TYPE_KINDS,
  readDecisionType,
  STATED_DECISION_TYPE_KINDS,
} from "@/api/lib/case-law/decision-type-kind";

type ValuesByJurisdiction = Readonly<Record<string, readonly string[]>>;

type CensusInput = {
  stored: ValuesByJurisdiction;
  adapterVocabulary: ValuesByJurisdiction;
  registered: readonly string[];
};

type CensusReport = {
  /** Values no table entry, docket rule or joined reading accounts for. */
  unmapped: string[];
  /** Defect: a docket number stored as the type (cz-nss before parser 16). */
  docketNumbers: string[];
  /** Defect: several forms joined into one value (sk-us `mkFormOfDecision`). */
  joined: string[];
  /** Table keys no jurisdiction stores and no adapter vocabulary names. */
  unaccounted: string[];
  /** Registered jurisdictions the inventory has no list for. */
  uncounted: string[];
  /** Lists that are not sorted and unique. */
  unsorted: string[];
};

const census = ({
  stored,
  adapterVocabulary,
  registered,
}: CensusInput): CensusReport => {
  const entries = [
    ...Object.entries(stored),
    ...Object.entries(adapterVocabulary),
  ];
  const byReading = (type: string) =>
    [
      ...new Set(
        entries.flatMap(([country, values]) =>
          values.filter(
            (value) => readDecisionType(value, country).type === type,
          ),
        ),
      ),
    ].toSorted();
  const keys = new Set(
    entries.flatMap(([, values]) => values.map(decisionTypeKey)),
  );
  return {
    unmapped: byReading("unmapped"),
    docketNumbers: byReading("docket"),
    joined: byReading("joined"),
    unaccounted: [
      ...Object.keys(STATED_DECISION_TYPE_KINDS).filter(
        (key) => !keys.has(key),
      ),
      ...Object.entries(JURISDICTION_DECISION_TYPE_KINDS).flatMap(
        ([country, kinds]) => {
          const stated = new Set(
            entries.flatMap(([scope, values]) =>
              scope === country ? values.map(decisionTypeKey) : [],
            ),
          );
          return Object.keys(kinds).filter((key) => !stated.has(key));
        },
      ),
    ],
    uncounted: registered.filter(
      (country) =>
        stored[country] === undefined &&
        adapterVocabulary[country] === undefined,
    ),
    unsorted: [
      ...Object.entries(stored),
      ...Object.entries(adapterVocabulary),
    ].flatMap(([country, list]) => {
      const canonical = [...new Set(list)].toSorted();
      return canonical.length === list.length &&
        canonical.every((value, index) => value === list[index])
        ? []
        : [country];
    }),
  };
};

/**
 * Defects production stores today, each owned by an adapter fix. The census
 * pins them, so the set can only shrink as replays clear them: a new docket or
 * joined value fails until it is fixed at its adapter or added here with one.
 */
const KNOWN_DEFECTS = {
  // cz-nss; parser 16 rejects a docket-shaped type, a replay clears these.
  docketNumbers: [
    "63 az 17/2026 - 28",
    "72 ad 59/2025 - 26",
    "8 a 17/2026 - 34",
    "8 af 24/2025 - 50",
  ],
  // sk-us stores the publisher's `mkFormOfDecision` list as one value.
  joined: [
    "nález,nález",
    "nález,nález,nález",
    "nález,nález,nález,nález,nález",
    "nález,nález,nález,nález,nález,nález,nález",
    "rozsudok,rozsudok",
    "uznesenie,nález",
    "uznesenie,uznesenie",
    "uznesenie,uznesenie,uznesenie",
    "uznesenie,uznesenie,uznesenie,uznesenie",
    "uznesenie,uznesenie,uznesenie,uznesenie,uznesenie",
    "uznesenie,uznesenie,uznesenie,uznesenie,uznesenie,uznesenie",
  ],
} as const;

const REGISTERED_JURISDICTIONS = [
  ...new Set(
    [
      ...Object.values(ADAPTER_MANIFESTS),
      ...Object.values(IMPORT_SOURCE_MANIFESTS),
    ].map(({ country }) => country),
  ),
];

const CENSUS_INPUT: CensusInput = {
  stored: inventory.jurisdictions,
  adapterVocabulary: inventory.adapterVocabulary,
  registered: REGISTERED_JURISDICTIONS,
};

test("every stored decision type has a canonical kind, for every registered jurisdiction", () => {
  expect(REGISTERED_JURISDICTIONS.length).toBeGreaterThan(0);
  expect(census(CENSUS_INPUT)).toEqual({
    unmapped: [],
    docketNumbers: [...KNOWN_DEFECTS.docketNumbers],
    joined: [...KNOWN_DEFECTS.joined],
    unaccounted: [],
    uncounted: [],
    unsorted: [],
  });
});

test("the census reports an unmapped type, a new defect, an orphan entry and an uncounted jurisdiction", () => {
  const unmapped = "zzz-nepojmenovaný-typ";
  const docket = "9 Azs 1/2027 - 12";
  const joined = "rozsudok,uznesenie";
  expect(readDecisionType(unmapped).type).toBe("unmapped");
  const { CZE, ...withoutCzech } = inventory.jurisdictions;
  const { CZE: _czechVocabulary, ...vocabularyWithoutCzech } =
    inventory.adapterVocabulary;
  const report = census({
    stored: {
      ...withoutCzech,
      SVK: [
        ...inventory.jurisdictions.SVK,
        docket,
        joined,
        unmapped,
      ].toSorted(),
    },
    adapterVocabulary: vocabularyWithoutCzech,
    registered: REGISTERED_JURISDICTIONS,
  });

  expect(report.unmapped).toEqual([unmapped]);
  expect(report.docketNumbers).toEqual([docket]);
  expect(report.joined).toContain(joined);
  // Czech-only spellings are now accounted for by nothing.
  expect(report.unaccounted).toContain("usn.");
  expect(report.uncounted).toEqual(["CZE"]);
  expect(CZE).toContain("usn.");
  expect(
    census({ ...CENSUS_INPUT, stored: { CZE: ["usnesení", "usn."] } }).unsorted,
  ).toEqual(["CZE"]);
});

test("every kind but the catch-all is stated by some table entry", () => {
  const stated = new Set<string>(Object.values(STATED_DECISION_TYPE_KINDS));
  expect(
    DECISION_TYPE_KINDS.filter(
      (kind) => kind !== DECISION_TYPE_KIND_OTHER && !stated.has(kind),
    ),
  ).toEqual([]);
});

test("the Czech acknowledgment-judgment code is a judgment in every stored casing", () => {
  // Ministry of Justice, Instrukce č. 9/2010, příloha č. 16, p. 414:
  // ROZS.UZN = Rozsudek pro uznání (uznání i zčásti).
  // https://msp.gov.cz/documents/11715/0/5a-2010-SIS.pdf/568382d4-e886-4663-be74-79a3a9b85041
  expect(inventory.jurisdictions.CZE).toContain("rozs.uzn");
  for (const stated of ["rozs.uzn", "ROZS.UZN", "Rozs.Uzn"]) {
    expect(decisionTypeKind(stated)).toBe("judgment");
  }
});

test("every title the competition authority prints is a stated type with a kind", () => {
  // The adapter stores the printed title lowercased; each must be in the
  // inventory and must not fall into `other`.
  const czechSpellings = new Set([
    ...inventory.jurisdictions.CZE,
    ...inventory.adapterVocabulary.CZE,
  ]);
  for (const printed of CZ_UOHS_PRINTED_DECISION_TYPES) {
    const stated = czUohsPrintedDecisionType(`ÚOHS\n${printed}\n`);
    expect(stated).toBe(printed.toLocaleLowerCase("cs"));
    expect(czechSpellings.has(stated ?? "")).toBe(true);
    expect(decisionTypeKind(stated)).not.toBe(DECISION_TYPE_KIND_OTHER);
  }
  expect(decisionTypeKind("příkaz")).toBe("decision");
  expect(decisionTypeKind("PŘÍKAZ")).toBe("decision");
});

test("every type the Hungarian parser stores is a stated type with a kind", () => {
  const hungarianSpellings = new Set([
    ...inventory.jurisdictions.HUN,
    ...inventory.adapterVocabulary.HUN,
  ]);
  for (const stated of HU_DECISION_TYPES) {
    expect(hungarianSpellings.has(stated)).toBe(true);
    expect(decisionTypeKind(stated, "HUN")).not.toBe(DECISION_TYPE_KIND_OTHER);
  }
  expect(decisionTypeKind("közbenső ítélet", "HUN")).toBe("judgment");
  expect(decisionTypeKind("részítélet", "HUN")).toBe("judgment");
});

test("jurisdiction spellings never expand the shared decision type keys", () => {
  const shared = decisionTypeKindsByKey();
  for (const [country, kinds] of Object.entries(
    JURISDICTION_DECISION_TYPE_KINDS,
  )) {
    const scoped = decisionTypeKindsByKey(country);
    for (const [key, kind] of Object.entries(kinds)) {
      expect(shared.has(key)).toBe(false);
      expect(scoped.get(key)).toBe(kind);
    }
  }
});

test("every kind holds no more keys than the listing opens ranges for", () => {
  for (const country of [
    undefined,
    ...Object.keys(JURISDICTION_DECISION_TYPE_KINDS),
  ]) {
    const overBudget = DECISION_TYPE_KINDS.filter(
      (kind) =>
        kind !== DECISION_TYPE_KIND_OTHER &&
        decisionTypeKeysOf(kind, country).length >
          DECISION_TYPE_KIND_KEY_BUDGET,
    ).map(
      (kind) =>
        `${kind}: ${String(decisionTypeKeysOf(kind, country).length)} keys`,
    );
    expect(overBudget).toEqual([]);
  }
});
