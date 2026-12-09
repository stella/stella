import fc from "fast-check";

/** The id of the property `failFromTimer` asserts. */
export const TIMER_PROPERTY_ID = "a property asserted from a timer";

/**
 * Asserts a failing property from a timer, so no test file is on the stack:
 * how bun runs a test a suite helper registered. Settles with what the
 * assertion threw.
 */
export const failFromTimer = (
  assert: (id: string, property: fc.IProperty<[number]>) => void,
): Promise<unknown> =>
  new Promise((resolve) => {
    const failing = fc.property(fc.constant(1), (one: number) => one !== 1);
    setTimeout(() => {
      try {
        assert(TIMER_PROPERTY_ID, failing);
        resolve(undefined);
      } catch (error) {
        resolve(error);
      }
    }, 0);
  });
