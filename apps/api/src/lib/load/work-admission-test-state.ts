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

let fixedRssBytes: number | undefined;

/**
 * The process memory the work pools judge. The test preload fixes it: the real
 * reading of a test process holds whatever the files before this one left.
 */
export const readAdmissionRssBytes = (): number =>
  fixedRssBytes ?? process.memoryUsage.rss();

export const fixAdmissionRssForTesting = (bytes: number): void => {
  fixedRssBytes = bytes;
};

/** Resets the admission if this process loaded it; nothing otherwise. */
export const resetLoadedWorkAdmissionForTesting = (): void => {
  resetLoadedAdmission?.();
};
