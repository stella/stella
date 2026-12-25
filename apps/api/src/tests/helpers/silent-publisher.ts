import { panic } from "better-result";
import { spyOn } from "bun:test";

import {
  fetchWithResolvedAddress,
  type safeOutboundFetchBytes,
} from "@/api/lib/auth/authorized-outbound-fetch";

const REQUEST_PARAM = "silent-publisher-request";

/**
 * Starts a request and returns the time limit its transport armed for it, not
 * yet running. The transport arms it before it first waits, so nothing else
 * runs while its timers are watched.
 */
const startWithHeldLimit = <T>(timeoutMs: number, start: () => T) => {
  const timers = spyOn(globalThis, "setTimeout");
  try {
    const started = start();
    const index = timers.mock.calls.findIndex(([, ms]) => ms === timeoutMs);
    const expire = timers.mock.calls.at(index)?.[0];
    const timer = timers.mock.results.at(index);
    if (index === -1 || expire === undefined || timer?.type !== "return") {
      return panic("The transport armed no time limit");
    }
    clearTimeout(timer.value);
    return { started, expire };
  } finally {
    timers.mockRestore();
  }
};

/**
 * A local publisher that accepts every request and never answers it: no
 * status line, no headers, no bytes. Requests reach it over the real outbound
 * transport, which enforces its own time limit; the caller's limit is recorded
 * and replaced by a short one so a test does not wait out the real one. The
 * short limit starts once the publisher has the request, however late that is.
 */
export const createSilentPublisher = ({ timeoutMs }: { timeoutMs: number }) => {
  const received: string[] = [];
  const requested: { url: string; timeoutMs: number | undefined }[] = [];
  const arrivals = new Map<string, () => void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, searchParams } = new URL(request.url);
      received.push(pathname);
      arrivals.get(searchParams.get(REQUEST_PARAM) ?? "")?.();
      // Holds the request open until the client gives up on it.
      await new Promise((resolve) => {
        request.signal.addEventListener("abort", resolve, { once: true });
      });
      return new Response(null, { status: 504 });
    },
  });
  const fetchBytesRequest: typeof safeOutboundFetchBytes = async (options) => {
    const url = new URL(options.url);
    requested.push({
      url: url.href,
      timeoutMs: options.timeoutMs,
    });
    const transportUrl = new URL(url);
    transportUrl.protocol = "http:";
    transportUrl.port = String(server.port);
    const requestId = String(requested.length);
    transportUrl.searchParams.set(REQUEST_PARAM, requestId);
    const send = async () =>
      await fetchWithResolvedAddress({
        permit: options.permit,
        url: transportUrl,
        addresses: [{ address: "127.0.0.1", family: 4 }],
        ...(options.transfer === undefined
          ? { maxBytes: options.maxBytes, timeoutMs }
          : { transfer: options.transfer }),
        headers: options.headers,
        signal: options.signal,
      });
    const limitMs = options.transfer?.totalTimeoutMs ?? timeoutMs;
    const { started, expire } = startWithHeldLimit(limitMs, send);
    let limit: ReturnType<typeof setTimeout> | undefined;
    arrivals.set(requestId, () => {
      limit = setTimeout(expire, limitMs);
    });
    try {
      return await started;
    } finally {
      arrivals.delete(requestId);
      clearTimeout(limit);
    }
  };
  return {
    fetchBytesRequest,
    received: () => [...received],
    requested: () => [...requested],
    stop: async () => {
      await server.stop(true);
    },
  };
};
