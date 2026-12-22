// parser-output-unchanged: test fixture lifecycle signal only; parsed output is unchanged.
// parser-output-unchanged: The test-runner mark only tells bun test processes apart from others; parsed output is unchanged.
// parser-output-unchanged: the store an exclusive gate uses in a test; parsed output is unchanged.

import type { PublisherRequestGateDependencies } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

let generation = 0;
let testRunner = false;

export const publisherGateFixtureGeneration = () => generation;

/** The test runner advances this signal; reading it imports no runtime graph. */
export const advancePublisherGateFixtureGeneration = () => {
  generation += 1;
};

/**
 * Whether the bun test preload has loaded in this process. It holds from the
 * first line of every test file, hooks included, unlike the generation, which
 * only moves around each test.
 */
export const publisherGateTestRunner = () => testRunner;

/** Called once by the bun test preload; nothing else marks a process. */
export const markPublisherGateTestRunner = () => {
  testRunner = true;
};

type ExclusiveGateTestStore = Required<
  Pick<PublisherRequestGateDependencies, "redis" | "now">
>;

const exclusiveGateTestStores = new Set<ExclusiveGateTestStore>();

/** The store an exclusive gate uses in a test that names none of its own. */
export const readExclusiveGateTestStore = ():
  ExclusiveGateTestStore | undefined => [...exclusiveGateTestStores].at(-1);

/**
 * Held by the test fetch helper for as long as it replaces fetch; the gate
 * reads it only in a local test run.
 */
export const provideExclusiveGateTestStore = (
  store: ExclusiveGateTestStore,
) => {
  const provided = { ...store };
  exclusiveGateTestStores.add(provided);
  return {
    withdraw: () => {
      exclusiveGateTestStores.delete(provided);
    },
  };
};

/** Leaves exclusive gates without a store until restored, as outside a test. */
export const withdrawExclusiveGateTestStore = () => {
  const withdrawn = [...exclusiveGateTestStores];
  exclusiveGateTestStores.clear();
  return {
    restore: () => {
      for (const store of withdrawn) {
        exclusiveGateTestStores.add(store);
      }
    },
  };
};
