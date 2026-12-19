import { panic, Result, UnhandledException } from "better-result";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId } from "@/api/lib/branded-types";
import { NonRedistributableSourcesError } from "@/api/lib/case-law/non-redistributable-sources";
import { CorpusServingGenerationAbsentError } from "@/api/lib/legal-search/corpus-index-generation-store";

import { createCaseLawSearchCallScope } from "./search-call-scope";

const PHRASINGS = 3;

test("a call's phrasings read the serving target and the court registry once", async () => {
  const scope = createCaseLawSearchCallScope();
  let targetReads = 0;
  let registryReads = 0;
  let sourceReads = 0;
  const readTarget = async () => {
    targetReads += 1;
    return await Promise.resolve(
      Result.err(
        new CorpusServingGenerationAbsentError({
          message: "No serving corpus generation: case_law",
          family: "case_law",
        }),
      ),
    );
  };
  const readRegistry = async () => {
    registryReads += 1;
    return await Promise.resolve(new Map());
  };

  const targets = await Promise.all(
    Array.from(
      { length: PHRASINGS },
      async () => await scope.servingTarget("CZE", readTarget),
    ),
  );
  const registries = await Promise.all(
    Array.from(
      { length: PHRASINGS },
      async () => await scope.courtWeights("court-registry", readRegistry),
    ),
  );

  await Promise.all(
    Array.from(
      { length: PHRASINGS },
      async () =>
        await scope.sourceRegistry("sources", async () => {
          sourceReads += 1;
          return await Promise.resolve(
            Result.ok({ excludedSourceIds: [], nameById: new Map() }),
          );
        }),
    ),
  );
  expect(sourceReads).toBe(1);
  expect(targetReads).toBe(1);
  expect(registryReads).toBe(1);
  expect(new Set(targets).size).toBe(1);
  expect(new Set(registries).size).toBe(1);
  // A phrasing that starts after the others still reads nothing.
  await scope.servingTarget("CZE", readTarget);
  expect(targetReads).toBe(1);
  // Another key is another read.
  await scope.servingTarget("SVK", readTarget);
  expect(targetReads).toBe(2);
});

test("a read that failed answers every phrasing of the call with its failure", async () => {
  const scope = createCaseLawSearchCallScope();
  const failure = new TypeError("registry unavailable");
  let reads = 0;
  const read = async () => {
    reads += 1;
    return await Promise.reject(failure);
  };
  const answers = await Promise.all(
    Array.from(
      { length: PHRASINGS },
      async () => await rejectionOf(scope.courtWeights("court-registry", read)),
    ),
  );
  expect(reads).toBe(1);
  expect(answers).toEqual(Array.from({ length: PHRASINGS }, () => failure));
  // A new call reads again.
  const next = createCaseLawSearchCallScope();
  await rejectionOf(next.courtWeights("court-registry", read));
  expect(reads).toBe(2);
});

test("servable copies join disjoint probes within a turn and remember exclusions only within their scope", async () => {
  const scope = createCaseLawSearchCallScope();
  const probes: string[][] = [];
  const read = async (keys: readonly string[]) => {
    probes.push([...keys]);
    return await Promise.resolve(new Map(keys.map((id) => [id, null])));
  };
  const [first, second] = await Promise.all([
    scope.servableCopies({ scope: "a", keys: ["1", "2"], read }),
    scope.servableCopies({ scope: "a", keys: ["2", "3"], read }),
    scope.servableCopies({ scope: "b", keys: ["1"], read }),
  ]);
  expect([...first.values.keys()]).toEqual(["1", "2"]);
  expect(new Set(second.values.keys())).toEqual(new Set(["2", "3"]));
  await scope.servableCopies({ scope: "a", keys: ["3"], read });
  expect(probes).toEqual([["1", "2", "3"], ["1"]]);
  await createCaseLawSearchCallScope().servableCopies({
    scope: "a",
    keys: ["3"],
    read,
  });
  expect(probes.at(-1)).toEqual(["3"]);
});

for (const stage of [
  "servableCopies",
  "candidateRows",
  "pageRows",
  "alternates",
] as const) {
  for (const badFirst of [true, false]) {
    test(`${stage} retries each phrasing's own keys when the ${badFirst ? "first" : "second"} contributes a failing key`, async () => {
      const scope = createCaseLawSearchCallScope();
      const bad = createSafeId<"caseLawDecision">();
      const good = createSafeId<"caseLawDecision">();
      const order = badFirst ? [bad, good] : [good, bad];
      const attempts: string[][] = [];
      const failure = new TypeError("unreadable decision");
      const check = (keys: Iterable<string>) => {
        const ids = [...keys];
        attempts.push(ids);
        if (ids.includes(bad)) {
          throw failure;
        }
      };
      const outcomes = await Promise.allSettled(
        order.map(async (id) => {
          const items = new Map([[String(id), id]]);
          switch (stage) {
            case "servableCopies":
              return await scope.servableCopies({
                scope: "filtered",
                keys: [id],
                read: async (keys) => {
                  check(keys);
                  return await Promise.resolve(
                    new Map(keys.map((key) => [key, null])),
                  );
                },
              });
            case "candidateRows":
            case "pageRows":
              return await scope.rows[stage]({
                scope: "filtered",
                items,
                read: async (batch) => {
                  check(batch.keys());
                  return await Promise.resolve({ rows: [], dispositions: [] });
                },
              });
            case "alternates":
              return await scope.rows.alternates({
                scope: "languages",
                items,
                read: async (batch) => {
                  check(batch.keys());
                  return await Promise.resolve({ alternatesFor: () => [] });
                },
              });
            default:
              stage satisfies never;
              return panic("Unknown case-law read stage");
          }
        }),
      );
      expect(attempts.at(0)).toEqual(order);
      const retries = attempts.slice(1);
      expect(retries).toHaveLength(2);
      expect(retries).toContainEqual([bad]);
      expect(retries).toContainEqual([good]);
      expect(outcomes.at(order.indexOf(bad))).toEqual({
        status: "rejected",
        reason: failure,
      });
      expect(outcomes.at(order.indexOf(good))?.status).toBe("fulfilled");
    });
  }
}

test("a single failed probe retains a non-error cause and never retries", async () => {
  let reads = 0;
  const cause = { reason: "unavailable" };
  const signal = AbortSignal.abort(cause);
  const error = await rejectionOf(
    createCaseLawSearchCallScope().servableCopies({
      scope: "filtered",
      keys: ["one"],
      read: async () => {
        reads += 1;
        signal.throwIfAborted();
        return await Promise.resolve(new Map());
      },
    }),
  );
  expect(reads).toBe(1);
  expect(error).toBeInstanceOf(UnhandledException);
  expect(error).toMatchObject({ cause });
});

test("a shared registry failure gives each consumer its own typed outcome", async () => {
  const scope = createCaseLawSearchCallScope();
  const failure = new NonRedistributableSourcesError({
    message: "unavailable",
  });
  const healthy = Result.ok({ excludedSourceIds: [], nameById: new Map() });
  let attempts = 0;
  const [owner, sibling] = await Promise.all([
    scope.sourceRegistry("sources", async () => {
      attempts += 1;
      return await Promise.resolve(
        attempts === 1 ? Result.err(failure) : healthy,
      );
    }),
    scope.sourceRegistry("sources", async () => await Promise.reject(failure)),
  ]);
  expect(attempts).toBe(2);
  expect(owner).toEqual(healthy);
  expect(Result.isError(sibling) && sibling.error).toBeInstanceOf(
    NonRedistributableSourcesError,
  );
  expect(
    await scope.sourceRegistry(
      "sources",
      async () => await Promise.resolve(healthy),
    ),
  ).toEqual(healthy);
});
