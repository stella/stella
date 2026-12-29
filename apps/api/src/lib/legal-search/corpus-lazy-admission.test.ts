import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  admitLazily,
  type CorpusRankingDemand,
  LAZY_ADMISSION_MAX_PROBES,
} from "./corpus-lazy-admission";
import { byScoreThenId, type RankedHit } from "./rerank";

/**
 * A candidate as the database and the scan know it. The scan holds up to
 * three copies of it, each scoring on its own; the database serves one of
 * them, none (refused), or one the scan has not reached (stale).
 */
type Candidate = {
  id: string;
  copyScores: number[];
  served:
    { type: "copy"; copy: number } | { type: "refused" } | { type: "stale" };
  group: string | null;
};

const candidateArbitrary = (id: string) =>
  fc.record({
    id: fc.constant(id),
    copyScores: fc.array(
      // Coarse scores, so ties between candidates happen.
      fc.integer({ min: 0, max: 12 }).map((score) => score / 4),
      { minLength: 1, maxLength: 3 },
    ),
    served: fc.oneof(
      {
        weight: 6,
        arbitrary: fc.record({
          type: fc.constant("copy" as const),
          copy: fc.nat(2),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({ type: fc.constant("refused" as const) }),
      },
      {
        weight: 1,
        arbitrary: fc.record({ type: fc.constant("stale" as const) }),
      },
    ),
    group: fc.option(fc.constantFrom("g1", "g2", "g3", "g4"), { nil: null }),
  });

const scenarioArbitrary = fc.integer({ min: 0, max: 90 }).chain((count) =>
  fc.record({
    candidates: fc.tuple(
      ...Array.from({ length: count }, (_unused, index) =>
        candidateArbitrary(`c${String(index).padStart(3, "0")}`),
      ),
    ),
    excludedGroups: fc.subarray(["g1", "g2", "g3", "g4"]),
    limit: fc.integer({ min: 1, max: 20 }),
    // A cursor below the top of the order: the window starts after it.
    cursor: fc.option(
      fc.record({
        score: fc.integer({ min: 0, max: 12 }).map((score) => score / 4),
        id: fc.constantFrom("c000", "c040", "c999"),
      }),
      { nil: null },
    ),
    // Ids known before this ranking (earlier rounds, sibling phrasings).
    knownShare: fc.integer({ min: 0, max: 3 }),
  }),
);

type Scenario = {
  candidates: Candidate[];
  excludedGroups: string[];
  limit: number;
  cursor: { score: number; id: string } | null;
  knownShare: number;
};

/** The score a candidate ranks at when its copy is served, as the blend gives it. */
const servedScore = (candidate: Candidate): number | null => {
  if (candidate.served.type !== "copy") {
    return null;
  }
  return candidate.copyScores[candidate.served.copy] ?? null;
};

/**
 * The eager ranking of the known candidates: served and reached ones only,
 * each language group folded into its best member, excluded groups dropped,
 * sorted by the blend's order.
 */
const rankKnownOf =
  (scenario: Scenario, known: ReadonlySet<string>) => (): RankedHit[] => {
    const best = new Map<string, RankedHit>();
    for (const candidate of scenario.candidates) {
      const score = servedScore(candidate);
      if (!known.has(candidate.id) || score === null) {
        continue;
      }
      const hit = {
        id: candidate.id,
        score,
        lexicalScore: score,
        citationAuthority: 0,
      };
      const token = candidate.group ?? `solo:${candidate.id}`;
      const held = best.get(token);
      if (held === undefined || byScoreThenId(hit, held) < 0) {
        best.set(token, hit);
      }
    }
    return [...best]
      .filter(([token]) => !scenario.excludedGroups.includes(token))
      .map(([, hit]) => hit)
      .toSorted(byScoreThenId);
  };

const afterCursor =
  (cursor: Scenario["cursor"]) =>
  (hit: RankedHit): boolean =>
    cursor === null || byScoreThenId(hit, cursor) > 0;

const demandOf = (scenario: Scenario): CorpusRankingDemand => ({
  size: scenario.limit + 1,
  settles: (prefix) =>
    prefix.filter(afterCursor(scenario.cursor)).length > scenario.limit,
  ahead:
    scenario.cursor === null
      ? undefined
      : (upper) =>
          !afterCursor(scenario.cursor)({
            ...upper,
            lexicalScore: 0,
            citationAuthority: 0,
          }),
});

/**
 * As `rankKnownOf`, but a group is shown under an id of its own (a statute
 * shown as the version that applies today), not as its best member.
 */
const rankFoldedKnownOf =
  (scenario: Scenario, known: ReadonlySet<string>) => (): RankedHit[] =>
    rankKnownOf(scenario, known)()
      .map((hit) => {
        const group = scenario.candidates.find(
          ({ id }) => id === hit.id,
        )?.group;
        return group === null || group === undefined
          ? hit
          : { ...hit, id: `shown:${group}` };
      })
      .toSorted(byScoreThenId);

const runLazy = async (
  scenario: Scenario,
  { folds = false }: { folds?: boolean } = {},
) => {
  const known = new Set(
    scenario.candidates
      .filter((_candidate, index) => index % 4 < scenario.knownShare)
      .map(({ id }) => id),
  );
  const knownBefore = new Set(known);
  const probes: (readonly string[])[] = [];
  const upperScoreById = new Map(
    scenario.candidates.map((candidate) => [
      candidate.id,
      Math.max(...candidate.copyScores),
    ]),
  );
  const admitted = await admitLazily({
    candidateIds: scenario.candidates.map(({ id }) => id),
    upperScoreById,
    isKnown: (id) => known.has(id),
    probe: async (ids) => {
      probes.push(ids);
      for (const id of ids) {
        known.add(id);
      }
      await Promise.resolve();
    },
    rankKnown: (folds ? rankFoldedKnownOf : rankKnownOf)(scenario, known),
    demand: demandOf(scenario),
    folds,
  });
  return { admitted, probes, knownBefore };
};

test("a lazily admitted ranking is a prefix of the eager one, settles the page, and probes at most three times among the eager probes", async () => {
  await assertProperty(
    "a lazily admitted ranking is a prefix of the eager one, settles the page, and probes at most three times among the eager probes",
    fc.asyncProperty(scenarioArbitrary, async (scenario) => {
      const all = new Set(scenario.candidates.map(({ id }) => id));
      const eager = rankKnownOf(scenario, all)();
      const { admitted, probes, knownBefore } = await runLazy(scenario);

      // The determined prefix is the eager ranking's own prefix, entry by
      // entry; a complete ranking is the eager one.
      expect(admitted.ranked).toEqual(eager.slice(0, admitted.ranked.length));
      if (admitted.complete) {
        expect(admitted.ranked).toEqual(eager);
      } else {
        // What the scan reads of it is settled: the page and one more past
        // the cursor, identical to the eager window's.
        const window = admitted.ranked.filter(afterCursor(scenario.cursor));
        expect(window.length).toBeGreaterThan(scenario.limit);
        expect(window.slice(0, scenario.limit + 1)).toEqual(
          eager
            .filter(afterCursor(scenario.cursor))
            .slice(0, scenario.limit + 1),
        );
      }
      // The bounds hold the eager ranking's length.
      expect(admitted.units.min).toBeLessThanOrEqual(eager.length);
      expect(admitted.units.max).toBeGreaterThanOrEqual(eager.length);

      // At most three probes, each of ids the eager read would probe, none
      // twice and none already known.
      expect(probes.length).toBe(admitted.probes);
      expect(probes.length).toBeLessThanOrEqual(LAZY_ADMISSION_MAX_PROBES);
      const probed = probes.flat();
      expect(new Set(probed).size).toBe(probed.length);
      for (const id of probed) {
        expect(all.has(id)).toBe(true);
        expect(knownBefore.has(id)).toBe(false);
      }
    }),
    { numRuns: 600 },
  );
});

test("a page settled by the first candidates probes only the first chunk", async () => {
  const candidates: Candidate[] = Array.from(
    { length: 300 },
    (_unused, index) => ({
      id: `c${String(index).padStart(3, "0")}`,
      copyScores: [1 - index / 1000],
      served: { type: "copy", copy: 0 },
      group: null,
    }),
  );
  const { admitted, probes } = await runLazy({
    candidates,
    excludedGroups: [],
    limit: 10,
    cursor: null,
    knownShare: 0,
  });
  expect(admitted.complete).toBe(false);
  expect(probes.map((ids) => ids.length)).toEqual([32]);
  expect(admitted.ranked.map(({ id }) => id)).toEqual(
    candidates.slice(0, 32).map(({ id }) => id),
  );
});

test("a ranking that shows a group under an id of its own is still a prefix of the eager one", async () => {
  await assertProperty(
    "a ranking that shows a group under an id of its own is still a prefix of the eager one",
    fc.asyncProperty(scenarioArbitrary, async (scenario) => {
      const all = new Set(scenario.candidates.map(({ id }) => id));
      const eager = rankFoldedKnownOf(scenario, all)();
      const { admitted } = await runLazy(scenario, { folds: true });

      expect(admitted.ranked).toEqual(eager.slice(0, admitted.ranked.length));
      if (admitted.complete) {
        expect(admitted.ranked).toEqual(eager);
      } else {
        const window = admitted.ranked.filter(afterCursor(scenario.cursor));
        expect(window.length).toBeGreaterThan(scenario.limit);
        expect(window.slice(0, scenario.limit + 1)).toEqual(
          eager
            .filter(afterCursor(scenario.cursor))
            .slice(0, scenario.limit + 1),
        );
      }
    }),
    { numRuns: 600 },
  );
});

test("a group shown under an id of its own settles no entry on an id tie-break", async () => {
  // c001 is read and leads group g1, shown as "shown:g1". c000 is unread, in
  // group g2, at the same score: the id tie-break between "shown:g1" and
  // c000 says nothing about where "shown:g2" ranks, so g1 is not settled.
  const scenario: Scenario = {
    candidates: [
      {
        id: "c000",
        copyScores: [1],
        served: { type: "copy", copy: 0 },
        group: "g2",
      },
      {
        id: "c001",
        copyScores: [1],
        served: { type: "copy", copy: 0 },
        group: "g1",
      },
    ],
    excludedGroups: [],
    limit: 0,
    cursor: null,
    knownShare: 0,
  };
  const known = new Set(["c001"]);
  const admitWith = async (folds: boolean) =>
    await admitLazily({
      candidateIds: ["c000", "c001"],
      upperScoreById: new Map([
        ["c000", 1],
        ["c001", 1],
      ]),
      isKnown: (id) => known.has(id),
      probe: async () => {
        await Promise.resolve();
      },
      rankKnown: rankFoldedKnownOf(scenario, known),
      demand: demandOf(scenario),
      folds,
    });
  const eager = rankFoldedKnownOf(scenario, new Set(["c000", "c001"]))();
  expect(eager.map(({ id }) => id)).toEqual(["shown:g2", "shown:g1"]);
  // Tie-broken by the candidate's id, the read entry would wrongly settle first.
  expect((await admitWith(false)).ranked.map(({ id }) => id)).toEqual([
    "shown:g1",
  ]);
  expect((await admitWith(true)).ranked).toEqual([]);
});
