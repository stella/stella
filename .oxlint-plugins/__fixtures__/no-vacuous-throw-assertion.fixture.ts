// Passive regression fixture for
// `no-vacuous-throw-assertion/no-vacuous-throw-assertion`.
/* oxlint-disable no-bare-error/no-bare-error -- fixture throws the native error types its assertions name */

import { expect } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

const corpusIndexId = (prefix: string, region: string): string => {
  if (!/^[a-z][a-z0-9_]*$/u.test(prefix)) {
    throw new TypeError(`corpus index prefix is not an identifier: ${prefix}`);
  }
  if (!/^[a-z]{3}$/u.test(region)) {
    throw new TypeError(`corpus index region is not alpha-3: ${region}`);
  }
  return `${prefix}_${region}`;
};

const loadCorpus = async (indexId: string): Promise<string> => {
  if (indexId === "") {
    throw new RangeError("corpus index id is empty");
  }
  return await Promise.resolve(indexId);
};

export const vacuousAssertions = (): void => {
  // MUST flag: any thrown value satisfies this, including an unrelated
  // TypeError from a renamed argument.
  // oxlint-disable-next-line no-vacuous-throw-assertion/no-vacuous-throw-assertion -- fixture: an unargumented toThrow pins no error
  expect(() => corpusIndexId("1_case_law", "svk")).toThrow();

  // MUST flag: the legacy alias is the same matcher.
  // oxlint-disable-next-line no-vacuous-throw-assertion/no-vacuous-throw-assertion -- fixture: toThrowError is the same unargumented assertion
  expect(() => corpusIndexId("", "svk")).toThrowError();
};

// bun-types declares `.rejects.toThrow` as void, so awaiting it trips
// type-aware lint; the assertion shape is what this fixture pins.
export const vacuousRejection = (): void => {
  // MUST flag: the `.rejects` chain is the same assertion over a promise.
  // oxlint-disable-next-line no-vacuous-throw-assertion/no-vacuous-throw-assertion -- fixture: an unargumented rejects.toThrow pins no error
  expect(loadCorpus("")).rejects.toThrow();
};

export const baseErrorAssertion = (): void => {
  // MUST flag: every error is an `Error`, so the class names nothing.
  // oxlint-disable-next-line no-vacuous-throw-assertion/no-vacuous-throw-assertion -- fixture: the base class pins no error
  expect(() => corpusIndexId("1_case_law", "svk")).toThrow(Error);
};

export const vacuousCapturedRejection = async (): Promise<void> => {
  // MUST flag: any rejection at all satisfies this.
  // oxlint-disable-next-line no-vacuous-throw-assertion/no-vacuous-throw-assertion -- fixture: presence of a rejection pins no reason
  expect(await rejectionOf(loadCorpus(""))).toBeInstanceOf(Error);

  // MUST flag: the same check through a constant nothing else reads.
  const failure = await rejectionOf(loadCorpus(""));
  // oxlint-disable-next-line no-vacuous-throw-assertion/no-vacuous-throw-assertion -- fixture: a constant does not add a reason
  expect(failure).toBeDefined();
};

export const namedCapturedRejection = async (): Promise<void> => {
  // Allowed: the message is the reason.
  expect(await rejectionOf(loadCorpus(""))).toMatchObject({
    message: "corpus index id is empty",
  });

  // Allowed: a narrowing step beside the check that names the reason.
  const failure = await rejectionOf(loadCorpus(""));
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toHaveProperty("message", "corpus index id is empty");
};

export const namedAssertions = (): void => {
  // Allowed: a message substring discriminates between errors.
  expect(() => corpusIndexId("1_case_law", "svk")).toThrow(
    "corpus index prefix is not an identifier",
  );

  // Allowed: a regex pins the shape of the message.
  expect(() => corpusIndexId("case_law_v1", "sk-1")).toThrow(
    /region is not alpha-3/u,
  );

  // Allowed: an error class pins the constructor.
  // expect-clean: no-vacuous-throw-assertion/no-vacuous-throw-assertion
  expect(loadCorpus("")).rejects.toThrow(RangeError);

  // Allowed: `.not.toThrow()` asserts the absence of every error, so there is
  // no error to name.
  expect(() => corpusIndexId("case_law_v1", "svk")).not.toThrow();
};

// Allowed: an unrelated method that happens to share the name is not an
// `expect(...)` assertion.
const retryPolicy = { toThrow: (): string => "escalate" };
export const unrelatedToThrow = retryPolicy.toThrow();
