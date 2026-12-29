/**
 * A burst of live events (an import, an extraction) reads a query again at
 * most this often. The first event refreshes at once and the last always does.
 */
export const LIVE_REFRESH_INTERVAL_MS = 1000;
