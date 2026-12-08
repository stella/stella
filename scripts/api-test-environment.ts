/**
 * The API test environment. It seeds `process.env` before the API modules
 * parse it, and the API resolves its runtime mode once, when the first of its
 * modules loads. Another test in the same Bun process that loads an API module
 * first fixes that mode before the environment is seeded.
 */
export const API_TEST_ENVIRONMENT_PATH = "apps/api/src/tests/setup-env.ts";
