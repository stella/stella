// parser-output-unchanged: test fixture lifecycle signal only; parsed output is unchanged.
// parser-output-unchanged: The test-runner mark only tells bun test processes apart from others; parsed output is unchanged.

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
