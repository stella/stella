// Allows response-driven query updates and rendering to enqueue the next round.
export const NETWORK_ROUND_SETTLE_MS = 150;

type RoundArrival<Token> = { token: Token; key: string; now: number };

export const createNetworkRoundController = <Token>() => {
  const held = new Map<Token, string>();
  const inFlight = new Set<Token>();
  const rounds: string[][] = [];
  let lastActivityAt = 0;
  let status: "measuring" | "loaded" = "measuring";

  return {
    arrive: ({ token, key, now }: RoundArrival<Token>) => {
      lastActivityAt = now;
      if (status === "loaded") {
        return;
      }
      held.set(token, key);
    },
    complete: (token: Token, now: number) => {
      // A request aborted while still held never reaches the network: drop it
      // so it neither counts as a round nor waits for a completion that has
      // already happened.
      if (held.delete(token)) {
        lastActivityAt = now;
        return;
      }
      if (!inFlight.delete(token)) {
        return;
      }
      lastActivityAt = now;
    },
    release: (now: number): Token[] => {
      if (
        status === "loaded" ||
        inFlight.size > 0 ||
        held.size === 0 ||
        now - lastActivityAt < NETWORK_ROUND_SETTLE_MS
      ) {
        return [];
      }
      const tokens = [...held.keys()];
      rounds.push([...held.values()]);
      for (const token of tokens) {
        inFlight.add(token);
      }
      held.clear();
      return tokens;
    },
    /**
     * Ends measurement. Held requests are let through either way, but a round
     * still held or in flight means the depth is incomplete, so finishing then
     * throws instead of accepting a short measurement.
     */
    finish: () => {
      const undrained = held.size + inFlight.size;
      status = "loaded";
      held.clear();
      inFlight.clear();
      if (undrained > 0) {
        throw new Error(
          `Network rounds did not drain before the measurement ended: ${String(undrained)} request(s) still held or in flight`,
        );
      }
    },
    /** Whether the token still waits for release (false once released or dropped). */
    holds: (token: Token) => held.has(token),
    get pending() {
      return held.size > 0 || inFlight.size > 0;
    },
    get loaded() {
      return status === "loaded";
    },
    get rounds() {
      return rounds.map((round) => [...round]);
    },
  };
};

/**
 * Ambient chrome and background telemetry endpoints that do not block a
 * route's primary content paint. Kept out of `criticalDepthChainOf` so
 * background polling or deferred chrome never inflates critical waterfall
 * depth measurements.
 */
const BACKGROUND_WATERFALL_ENDPOINTS = new Set([
  "GET /health",
  "GET /v1/notifications",
  "GET /v1/notifications/unread-count",
  "GET /v1/signals/count",
  "GET /v1/mcp/connectors",
  "GET /v1/desktop/presence",
  "GET /v1/chat/threads",
  "GET /v1/chat/threads/grouped",
]);

/**
 * Endpoints that are ambient background chrome on most routes, but supply
 * primary page content on specific routes where they must stay in the
 * critical depth chain.
 */
const ROUTE_PRIMARY_ENDPOINTS: Readonly<Record<string, ReadonlySet<string>>> = {
  "/chat/history": new Set([
    "GET /v1/chat/threads",
    "GET /v1/chat/threads/grouped",
  ]),
  "/settings/organization/tools": new Set(["GET /v1/mcp/connectors"]),
};

export const isBackgroundWaterfallEndpoint = (
  key: string,
  route?: string,
): boolean => {
  if (route !== undefined && ROUTE_PRIMARY_ENDPOINTS[route]?.has(key)) {
    return false;
  }
  return BACKGROUND_WATERFALL_ENDPOINTS.has(key);
};

/**
 * Projects a full round chain down to rounds that carry at least one
 * content-blocking request, dropping ambient-only trailing rounds.
 */
export const criticalDepthChainOf = (
  depthChain: readonly (readonly string[])[],
  route?: string,
): string[][] =>
  depthChain
    .map((round) =>
      round.filter((key) => !isBackgroundWaterfallEndpoint(key, route)),
    )
    .filter((round) => round.length > 0);
