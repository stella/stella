/**
 * The header the edge adds to every request it passes on to the web server and
 * the API, proving that the request came through it. The deployment
 * configuration uses the same name; rename it on both sides in one change.
 */
export const ORIGIN_VERIFY_HEADER = "x-stella-origin-verify";
