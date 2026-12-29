/** The shared wrapper that retries a blobless checkout. */
export const RETRYING_CHECKOUT_ACTION =
  "stella/.github/actions/partial-clone-checkout@";

/**
 * Actions that check a repository out: GitHub's own, and the shared wrapper,
 * which forwards every input to it. A step using either reads the same `ref`,
 * `repository`, `path` and credential inputs. This module imports nothing, so
 * the classification tooling's sparse checkout can load it on its own.
 */
const REPOSITORY_CHECKOUT_ACTIONS = [
  "actions/checkout@",
  RETRYING_CHECKOUT_ACTION,
] as const;

/**
 * What a checkout that retries once can take. libcurl gives up on an
 * unanswered connection after 300 s, which git cannot configure;
 * actions/checkout then waits 10 to 20 s and fetches again. One such retry
 * measured 320 s against a local server; the rest of the 6 minutes is for the
 * fetch itself.
 */
export const CHECKOUT_RETRY_MINUTES = 6;

/**
 * The same for a checkout that ends its first download after its own limit:
 * that limit, the wait of up to 20 s, and a minute for the next download.
 */
export const limitedCheckoutRetryMinutes = (
  inputs: Record<string, unknown>,
): number | undefined => {
  const limit = inputs["first-attempt-timeout-seconds"];
  return typeof limit === "string" && /^[1-9]\d{0,4}$/u.test(limit)
    ? (Number(limit) + 20 + 60) / 60
    : undefined;
};

export const isRepositoryCheckoutAction = (uses: unknown): uses is string =>
  typeof uses === "string" &&
  REPOSITORY_CHECKOUT_ACTIONS.some((prefix) => uses.startsWith(prefix));
