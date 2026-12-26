import { beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { createTestState } from "@stll/test-state";

import {
  assertProperty,
  drawPropertySamples,
  PROPERTY_TEST_SEED_ENV,
  PROPERTY_TEST_TIMEOUT_BASE_MS_ENV,
  propertyConfig,
  propertySeed,
  PropertyTestConfigError,
  propertyTestDefaultTimeout,
  propertyTestTimeout,
} from "./index";

const FACTOR_ENV = "PROPERTY_TEST_NUM_RUNS_FACTOR";

const state = createTestState({ file: import.meta.path, config: {} });

type EnvValues = Record<string, string | undefined>;

const applyEnv = (values: EnvValues): void => {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      state.deleteEnv(key);
    } else {
      state.setEnv(key, value);
    }
  }
};

// Scopes overrides within one test; the fixture restores the rest after it.
const withEnv = async (
  overrides: EnvValues,
  run: () => void | Promise<void>,
): Promise<void> => {
  const previous = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, process.env[key]]),
  );
  applyEnv(overrides);
  try {
    await run();
  } finally {
    applyEnv(previous);
  }
};

beforeEach(() => {
  state.deleteEnv(FACTOR_ENV);
  state.deleteEnv(PROPERTY_TEST_SEED_ENV);
});

describe("propertyConfig", () => {
  test("defaults omitted seeds to the tier policy", async () => {
    for (const factor of [undefined, "1", "10"]) {
      await withEnv(
        { [FACTOR_ENV]: factor, [PROPERTY_TEST_SEED_ENV]: undefined },
        () => {
          expect(propertyConfig().seed).toBe(propertySeed());
          expect(propertyConfig({ numRuns: 20 }).seed).toBe(propertySeed());
          expect("seed" in propertyConfig()).toBe(factor !== "10");
        },
      );
    }
  });

  test("uses the replay seed by default in every tier", async () => {
    for (const factor of [undefined, "10"]) {
      await withEnv(
        { [FACTOR_ENV]: factor, [PROPERTY_TEST_SEED_ENV]: "1234" },
        () => {
          expect(propertyConfig().seed).toBe(1234);
        },
      );
    }
  });

  test("preserves explicitly supplied seeds including an unset seed", async () => {
    await withEnv(
      { [FACTOR_ENV]: "10", [PROPERTY_TEST_SEED_ENV]: "1234" },
      () => {
        for (const seed of [0, 42, -42]) {
          expect(propertyConfig({ seed }).seed).toBe(seed);
        }
        expect("seed" in propertyConfig({ seed: undefined })).toBe(false);
      },
    );
  });

  test("rejects an invalid default replay seed before generation", async () => {
    await withEnv({ [PROPERTY_TEST_SEED_ENV]: "1.5" }, () => {
      expect(() => propertyConfig()).toThrow(PropertyTestConfigError);
      expect(propertyConfig({ seed: 42 }).seed).toBe(42);
    });
  });

  test("passes per-test numRuns through unchanged at the neutral factor", async () => {
    await withEnv({ [FACTOR_ENV]: undefined }, () => {
      expect(propertyConfig({ numRuns: 200 }).numRuns).toBe(200);
    });
  });

  test("defaults to fast-check's own numRuns when none is given", async () => {
    await withEnv({ [FACTOR_ENV]: undefined }, () => {
      expect(propertyConfig().numRuns).toBe(100);
    });
  });

  test("scales numRuns by the nightly factor (rounding up)", async () => {
    await withEnv({ [FACTOR_ENV]: "10" }, () => {
      expect(propertyConfig({ numRuns: 50 }).numRuns).toBe(500);
    });
    await withEnv({ [FACTOR_ENV]: "2.5" }, () => {
      // 75 * 2.5 = 187.5 -> 188
      expect(propertyConfig({ numRuns: 75 }).numRuns).toBe(188);
    });
  });

  test("ignores a factor below 1 or non-numeric so coverage never weakens", async () => {
    for (const raw of ["0", "0.5", "-3", "abc", ""]) {
      await withEnv({ [FACTOR_ENV]: raw }, () => {
        expect(propertyConfig({ numRuns: 80 }).numRuns).toBe(80);
      });
    }
  });

  test("enables verbose reporting under CI, quiet otherwise", async () => {
    for (const raw of ["true", "1", "yes"]) {
      await withEnv({ CI: raw }, () => {
        expect(propertyConfig().verbose).toBe(true);
      });
    }
    // Absent or an explicit opt-out keeps it quiet.
    for (const raw of [undefined, "false", "0", ""]) {
      await withEnv({ CI: raw }, () => {
        expect(propertyConfig().verbose).toBe(false);
      });
    }
  });

  test("lets a caller override the defaults explicitly", async () => {
    await withEnv({ CI: "true", [FACTOR_ENV]: "10" }, () => {
      const params = propertyConfig({ numRuns: 30, verbose: false });
      expect(params.verbose).toBe(false);
      // numRuns is still scaled from the caller's per-test budget.
      expect(params.numRuns).toBe(300);
    });
  });
});

describe("propertyTestTimeout", () => {
  test("scales the base timeout by the nightly factor", async () => {
    await withEnv({ [FACTOR_ENV]: undefined }, () => {
      expect(propertyTestTimeout(15_000)).toBe(15_000);
    });
    await withEnv({ [FACTOR_ENV]: "10" }, () => {
      expect(propertyTestTimeout(15_000)).toBe(150_000);
    });
  });

  test("scales the owning runner's baseline without lowering it", async () => {
    await withEnv(
      {
        [FACTOR_ENV]: undefined,
        [PROPERTY_TEST_TIMEOUT_BASE_MS_ENV]: "30000",
      },
      () => {
        expect(propertyTestDefaultTimeout()).toBe(30_000);
      },
    );
    await withEnv(
      {
        [FACTOR_ENV]: "10",
        [PROPERTY_TEST_TIMEOUT_BASE_MS_ENV]: "30000",
      },
      () => {
        expect(propertyTestDefaultTimeout()).toBe(300_000);
      },
    );
  });

  test("uses the default timeout baseline", async () => {
    await withEnv(
      {
        [FACTOR_ENV]: undefined,
        [PROPERTY_TEST_TIMEOUT_BASE_MS_ENV]: undefined,
      },
      () => {
        expect(propertyTestDefaultTimeout()).toBe(5000);
      },
    );
  });

  test("rejects an invalid owning-runner baseline", async () => {
    for (const raw of ["0", "-1", "1.5", "not-a-number"]) {
      await withEnv({ [PROPERTY_TEST_TIMEOUT_BASE_MS_ENV]: raw }, () => {
        expect(propertyTestDefaultTimeout).toThrow(PropertyTestConfigError);
      });
    }
  });
});

describe("propertySeed", () => {
  test("is a stable seed in PR CI, where the factor is unset", async () => {
    await withEnv(
      { [FACTOR_ENV]: undefined, [PROPERTY_TEST_SEED_ENV]: undefined },
      () => {
        const seed = propertySeed();

        expect(seed).toBeDefined();
        expect(seed).toBe(propertySeed());
      },
    );
  });

  /**
   * The nightly sweep already runs every property ten times longer. Reusing
   * one seed there would re-walk the same inputs every night, so it draws a
   * fresh one instead.
   */
  test("is absent during the nightly sweep, so fast-check explores", async () => {
    await withEnv(
      { [FACTOR_ENV]: "10", [PROPERTY_TEST_SEED_ENV]: undefined },
      () => {
        expect(propertySeed()).toBeUndefined();
      },
    );
  });

  test("keeps the fixed seed at the neutral factor", async () => {
    await withEnv(
      { [FACTOR_ENV]: "1", [PROPERTY_TEST_SEED_ENV]: undefined },
      () => {
        expect(propertySeed()).toBeDefined();
      },
    );
  });

  /** How a nightly failure is replayed without editing the test. */
  test("honors an explicitly pinned seed, sweep or not", async () => {
    for (const factor of [undefined, "10"]) {
      await withEnv(
        { [FACTOR_ENV]: factor, [PROPERTY_TEST_SEED_ENV]: "1234" },
        () => {
          expect(propertySeed()).toBe(1234);
        },
      );
    }
  });

  test("rejects a pinned seed that is not an integer", async () => {
    for (const raw of ["1.5", "not-a-number"]) {
      await withEnv({ [PROPERTY_TEST_SEED_ENV]: raw }, () => {
        expect(propertySeed).toThrow(PropertyTestConfigError);
      });
    }
  });
});

describe("drawPropertySamples", () => {
  const seedOf = (label: string): number =>
    Number(/^PROPERTY_TEST_SEED=(-?\d+) /u.exec(label)?.[1]);

  test("draws under an explicit seed and labels every sample with it", async () => {
    const expected = await fc.sample(fc.integer(), { numRuns: 20, seed: 77 });
    const samples = await drawPropertySamples(fc.integer(), {
      numRuns: 20,
      seed: 77,
    });

    expect(samples.map(({ value }) => value)).toEqual(expected);
    expect(samples.map(({ label }) => seedOf(label))).toEqual(
      Array.from({ length: 20 }, () => 77),
    );
  });

  test("resolves the seed from the tier policy, generating one while exploring", async () => {
    await withEnv(
      { [FACTOR_ENV]: undefined, [PROPERTY_TEST_SEED_ENV]: "1234" },
      async () => {
        const first = (
          await drawPropertySamples(fc.integer(), { numRuns: 1 })
        ).at(0);
        expect(seedOf(first?.label ?? "")).toBe(1234);
      },
    );
    await withEnv(
      { [FACTOR_ENV]: undefined, [PROPERTY_TEST_SEED_ENV]: undefined },
      async () => {
        const first = (
          await drawPropertySamples(fc.integer(), { numRuns: 1 })
        ).at(0);
        expect(seedOf(first?.label ?? "")).toBe(propertySeed() ?? Number.NaN);
      },
    );
    await withEnv(
      { [FACTOR_ENV]: "10", [PROPERTY_TEST_SEED_ENV]: undefined },
      async () => {
        const first = (
          await drawPropertySamples(fc.integer(), { numRuns: 1 })
        ).at(0);
        expect(first?.label).toMatch(
          /^PROPERTY_TEST_SEED=-?\d+ PROPERTY_TEST_NUM_RUNS_FACTOR=10 sample 0: /u,
        );
        expect(Number.isSafeInteger(seedOf(first?.label ?? ""))).toBe(true);
      },
    );
  });

  test("a labelled seed replays the exact batch, ignoring a replay path", async () => {
    await withEnv(
      { [FACTOR_ENV]: "3", [PROPERTY_TEST_SEED_ENV]: undefined },
      async () => {
        const drawn = await drawPropertySamples(fc.string(), { numRuns: 10 });
        const seed = String(seedOf(drawn.at(0)?.label ?? ""));
        await withEnv(
          { [PROPERTY_TEST_SEED_ENV]: seed, PROPERTY_TEST_PATH: "0:1" },
          async () => {
            expect(
              await drawPropertySamples(fc.string(), { numRuns: 10 }),
            ).toEqual(drawn);
          },
        );
      },
    );
  });

  test("a failing sample's message names its seed, index and value", async () => {
    const samples = await drawPropertySamples(fc.nat(), {
      numRuns: 5,
      seed: 77,
    });
    const failing = samples.at(1);
    expect(() => {
      for (const [index, { value, label }] of samples.entries()) {
        expect(index === 1 ? -1 : value, label).toBeGreaterThanOrEqual(0);
      }
    }).toThrow(
      `PROPERTY_TEST_SEED=77 sample 1: ${fc.stringify(failing?.value)}`,
    );
  });
});

describe("assertProperty", () => {
  test("raw runner parameters apply one run factor with an unset seed", async () => {
    await withEnv(
      { [FACTOR_ENV]: "3", [PROPERTY_TEST_SEED_ENV]: undefined },
      async () => {
        const values: number[] = [];
        await assertProperty(
          "raw runner parameters apply one run factor with an unset seed",
          fc.property(fc.constant(1), (value) => {
            values.push(value);
          }),
          { numRuns: 2, seed: undefined },
        );
        expect(values).toEqual([1, 1, 1, 1, 1, 1]);
      },
    );
  });
});
