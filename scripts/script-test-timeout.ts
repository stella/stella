/**
 * Per-test limit of the repository's script tests. Every runner of those
 * tests passes it, so a test that waits for real processes has the same time
 * wherever it runs. scripts/ci-checks-partition.test.ts binds the CI check.
 */
export const SCRIPT_TEST_TIMEOUT_MS = 35_000;

// Hosted scans and subprocesses can take several times their median on a busy runner. Allow six times the measured normal milliseconds.
export const HOSTED_SCAN_FACTOR = 6;
