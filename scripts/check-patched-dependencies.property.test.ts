import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  applyPatchRekeys,
  inspectPatchRekeys,
  patchFileFor,
  type PatchRekey,
  planStalePatches,
  type StalePatchPlan,
} from "./check-patched-dependencies";
import { copies, lockfile } from "./check-patched-dependencies.test-support";

const NAME = fc.stringMatching(/^(?:@[a-z]{1,6}\/)?[a-z][a-z0-9-]{0,8}$/u);
const VERSION = fc
  .tuple(fc.nat(30), fc.nat(30), fc.nat(30))
  .map((parts) => parts.join("."));

type TreePackage = { name: string; from: string; to: string | undefined };

/** Patched packages, each resolved at its patched version or bumped away. */
const PATCHED_TREE = fc
  .uniqueArray(
    fc.record({
      name: NAME,
      from: VERSION,
      bump: fc.option(VERSION, { nil: undefined }),
    }),
    { minLength: 1, maxLength: 6, selector: ({ name }) => name },
  )
  .map((packages): TreePackage[] =>
    packages.map(({ name, from, bump }) => ({
      name,
      from,
      to: bump === from ? undefined : bump,
    })),
  );

const treeInputs = (packages: readonly TreePackage[]) => ({
  manifestText: `${JSON.stringify(
    {
      name: "root",
      resolutions: { left: "1.0.0" },
      patchedDependencies: Object.fromEntries(
        packages.map(({ name, from }) => [
          `${name}@${from}`,
          patchFileFor(name, from),
        ]),
      ),
      trustedDependencies: ["lefthook"],
    },
    null,
    2,
  )}\n`,
  lockText: lockfile({
    packages: Object.fromEntries(
      packages.map(({ name, from, to }) => [name, `${name}@${to ?? from}`]),
    ),
    patches: Object.fromEntries(
      packages
        .filter(({ to }) => to === undefined)
        .map(({ name, from }) => [`${name}@${from}`, patchFileFor(name, from)]),
    ),
  }),
  unpatchedCopiesText: copies(),
});

const expectedRekeys = (packages: readonly TreePackage[]): PatchRekey[] =>
  packages.flatMap(({ name, from, to }) =>
    to === undefined
      ? []
      : [
          {
            name,
            from,
            to,
            fromFile: patchFileFor(name, from),
            toFile: patchFileFor(name, to),
          },
        ],
  );

const rekeysOf = (plan: StalePatchPlan): PatchRekey[] => {
  if (plan.status === "invalid") {
    throw new TypeError(plan.errors.join("\n"));
  }
  return plan.stale.flatMap((stale) =>
    stale.status === "rekey" ? [stale.rekey] : [],
  );
};

describe("planStalePatches", () => {
  test("re-keys exactly the bumped packages, and a re-keyed tree plans nothing", async () => {
    await assertProperty(
      "re-keys exactly the bumped packages, and a re-keyed tree plans nothing",
      fc.property(PATCHED_TREE, (packages) => {
        const inputs = treeInputs(packages);
        const plan = planStalePatches(inputs);
        const rekeys = rekeysOf(plan);
        expect(rekeys).toEqual(expectedRekeys(packages));
        expect(plan).toEqual({
          status: "planned",
          stale: rekeys.map((rekey) => ({ status: "rekey", rekey })),
        });

        const moved = applyPatchRekeys(inputs.manifestText, rekeys);
        expect(planStalePatches({ ...inputs, manifestText: moved })).toEqual({
          status: "planned",
          stale: [],
        });
      }),
      { numRuns: 200 },
    );
  });
});

describe("inspectPatchRekeys", () => {
  test("replays every generated re-key byte for byte", async () => {
    await assertProperty(
      "replays every generated re-key byte for byte",
      fc.property(PATCHED_TREE, (packages) => {
        const { manifestText } = treeInputs(packages);
        const rekeys = expectedRekeys(packages);
        const moved = applyPatchRekeys(manifestText, rekeys);
        if (rekeys.length === 0) {
          expect(moved).toBe(manifestText);
          expect(inspectPatchRekeys(manifestText, moved)).toEqual({
            status: "unchanged",
          });
          return;
        }
        expect(inspectPatchRekeys(manifestText, moved)).toEqual({
          status: "rekeyed",
          rekeys,
          replayed: moved,
        });
      }),
      { numRuns: 200 },
    );
  });
});
