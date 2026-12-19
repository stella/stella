import { Result } from "better-result";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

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
