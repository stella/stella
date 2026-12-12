/**
 * The test reset of the process's work admission, registered by the
 * admission module when it loads. Dependency-free, so the test preload that
 * resets after every test neither loads the admission (its limits, logger and
 * environment) nor runs before a process that never used it.
 */
let resetLoadedAdmission: (() => void) | undefined;

export const registerWorkAdmissionTestReset = (reset: () => void): void => {
  resetLoadedAdmission = reset;
};

/** Resets the admission if this process loaded it; nothing otherwise. */
export const resetLoadedWorkAdmissionForTesting = (): void => {
  resetLoadedAdmission?.();
};
