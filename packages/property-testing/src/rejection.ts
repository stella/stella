import { panic } from "better-result";

/** The reason a promise rejects with; a promise that resolves fails the test. */
export const rejectionOf = async (
  promise: PromiseLike<unknown>,
): Promise<unknown> => {
  // Settle first and judge afterwards, so the failure for a resolved promise is
  // never mistaken for the rejection under test.
  const settled = await Promise.resolve(promise)
    .then((value) => ({ resolved: true, value }) as const)
    .catch((error: unknown) => ({ resolved: false, error }) as const);
  return settled.resolved
    ? panic(
        `Expected a rejection, but the promise resolved with ${String(settled.value)}`,
      )
    : settled.error;
};
