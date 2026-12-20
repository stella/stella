// parser-output-unchanged: pushEach moved here from shared-inlines.ts with the same body, now typed for any list.
/**
 * Appends each item in turn. A spread passes every item as one call
 * argument, and past the engine's argument limit the call throws, so a list
 * whose length a document decides is appended this way. `items` must not be
 * `target`: the loop reads the list as it grows.
 */
export const pushEach = <T>(target: T[], items: readonly T[]): void => {
  for (const item of items) {
    target.push(item);
  }
};
