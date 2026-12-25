import type { BrowserContext } from "@playwright/test";

const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
]);
const NETWORK_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "ws:",
  "wss:",
]);

const isOutside = (url: URL) =>
  NETWORK_PROTOCOLS.has(url.protocol) && !LOCAL_HOSTNAMES.has(url.hostname);

type StackOnlyNetworkOptions = {
  /** An outside origin the journey itself asks for; still never reached. */
  expected: string;
};

/**
 * Keeps every page of the context on this computer: a request or socket to any
 * other host is stopped before it is sent. Returns the origins stopped, without
 * the expected one, for the journey to find empty at its end.
 */
export const allowOnlyStackRequests = async (
  context: BrowserContext,
  { expected }: StackOnlyNetworkOptions,
) => {
  const stopped = new Set<string>();
  const record = (url: URL) => {
    if (url.origin !== expected) {
      stopped.add(url.origin);
    }
  };
  await context.route(isOutside, async (route) => {
    record(new URL(route.request().url()));
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket(isOutside, async (socket) => {
    record(new URL(socket.url()));
    await socket.close();
  });
  return () => [...stopped];
};
