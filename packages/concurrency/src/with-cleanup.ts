/**
 * Run `operation`, then `cleanup` whether it succeeded, rejected or threw.
 * The outcome of `operation` passes through unchanged.
 *
 * React Compiler skips a component that holds a `finally`, so a component or
 * hook lowers its in-flight flag through this instead.
 */
export const withCleanup = async <T>(
  operation: () => Promise<T>,
  cleanup: () => void,
): Promise<T> => {
  try {
    return await operation();
  } finally {
    cleanup();
  }
};
