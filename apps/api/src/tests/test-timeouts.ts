/** Baseline passed to API test children and property-test timeout scaling. */
export const API_TEST_TIMEOUT_MS = 30_000;

/** What a test needs of its limit before and after its longest wait. */
const WAIT_REPORT_MARGIN_MS = 10_000;

/**
 * The longest one wait inside a test lasts. A wait as long as the test's own
 * limit reports nothing: the limit ends the test before the wait can say what
 * it waited for.
 */
export const API_TEST_WAIT_TIMEOUT_MS =
  API_TEST_TIMEOUT_MS - WAIT_REPORT_MARGIN_MS;

/** Deadline for successful network, queue, and database exchanges on loaded CI. */
export const HAPPY_PATH_TIMEOUT_MS = 30_000;
