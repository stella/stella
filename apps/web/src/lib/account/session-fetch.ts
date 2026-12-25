import { TaggedError } from "better-result";
import * as v from "valibot";

import type { PageMember } from "@stll/api-contract/page-member";
import { SESSION_REFUSED_HEADER } from "@stll/api-contract/session-refusal";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { fetchWithTimeout } from "@stll/fetch";
import type { FetchTimeout, FetchWithTimeoutInit } from "@stll/fetch";

import { AUTH_REQUEST_TIMEOUT_MS, sessionReadUrl } from "@/boot-prefetch";
import { readPageMember } from "@/lib/account/page-member";
import { browserAuthBaseUrl } from "@/lib/api-url";

/**
 * The one way to send a request that carries the session cookie.
 *
 * Turning two-factor sign-in on or off replaces the session. A request on its
 * way then still names the one before, and the server refuses it without
 * running it. It is sent once more when the same member is signed in, in the
 * same organization; otherwise the refusal stands. The caller's signal and time
 * limit cover the whole of it, as they do one request.
 *
 * It follows no redirect: a request with the cookie does not go on to storage.
 * A file the API stores is read with `fetchStoredFileByLink`.
 */

type SendRequest = typeof fetchWithTimeout;

/** Held by every tab's request that may replace the session. */
const SESSION_CHANGE_LOCK = "stella-session-change";
/** Longer than such a request may take. */
const SESSION_CHANGE_WAIT_MS = AUTH_REQUEST_TIMEOUT_MS + 2000;

/** Absent on a page served over plain HTTP. */
const webLocks = (): LockManager | null | undefined => navigator.locks;

// This tab's own changes, for a page without Web Locks.
let changesInTab: Promise<void> = Promise.resolve();

const sendSessionChange: SendRequest = async (input, init) => {
  const send = async () => await fetchWithTimeout(input, init);
  const locks = webLocks();
  if (locks) {
    return await locks.request(SESSION_CHANGE_LOCK, { mode: "shared" }, send);
  }
  const change = send();
  const earlier = changesInTab;
  changesInTab = (async () => {
    await Promise.allSettled([earlier, change]);
  })();
  return await change;
};

/** Resolves once the browser holds the cookies of every change under way. */
const sessionChangesSettled = async (): Promise<void> => {
  const locks = webLocks();
  // A change that takes too long, or a lock a frozen tab keeps, ends the wait,
  // not the request behind it.
  await Promise.allSettled([
    withTimeout(
      async (signal) => {
        await (locks
          ? locks.request(SESSION_CHANGE_LOCK, { signal }, () => undefined)
          : changesInTab);
      },
      { label: "session-change", timeoutMs: SESSION_CHANGE_WAIT_MS },
    ),
  ]);
};

const storedSessionSchema = v.nullable(
  v.object({
    user: v.object({ id: v.string() }),
    session: v.object({
      activeOrganizationId: v.nullish(v.string(), null),
    }),
  }),
);

class SessionReadError extends TaggedError("SessionReadError")<{
  message: string;
  cause?: unknown;
}> {}

/** The member the browser's cookies stand for now. A failed read rejects. */
const readSignedInMember = async (): Promise<PageMember | null> => {
  const response = await fetchWithTimeout(
    `${sessionReadUrl(browserAuthBaseUrl())}?disableCookieCache=true`,
    {
      credentials: "include",
      redirect: "error",
      timeout: { type: "total", ms: AUTH_REQUEST_TIMEOUT_MS },
    },
  );
  const stored = response.ok
    ? v.safeParse(storedSessionSchema, await response.json())
    : undefined;
  if (stored?.success !== true) {
    return await Promise.reject(
      new SessionReadError({
        message: "The session could not be read.",
        cause: stored?.issues ?? response.status,
      }),
    );
  }
  return stored.output === null
    ? null
    : {
        userId: stored.output.user.id,
        organizationId: stored.output.session.activeOrganizationId,
      };
};

// The read the refusals that arrive before it is sent share. A later one may
// answer a newer change and reads again.
let upcomingRead: Promise<PageMember | null> | undefined;

const readMemberAfterChanges = async (): Promise<PageMember | null> => {
  upcomingRead ??= (async () => {
    await sessionChangesSettled();
    upcomingRead = undefined;
    return await readSignedInMember();
  })();
  return await upcomingRead;
};

type WaitLimit = {
  /** The caller's own signals. */
  signals: readonly AbortSignal[];
  timeoutMs: number;
};

/** `shared` for one caller, whose limits end its wait and not the work. */
const waitWhileWanted = async <T>(
  shared: Promise<T>,
  { signals, timeoutMs }: WaitLimit,
): Promise<T> => {
  const signal = AbortSignal.any([...signals, AbortSignal.timeout(timeoutMs)]);
  const { promise: unwanted, reject } = Promise.withResolvers<never>();
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  try {
    return await Promise.race([shared, unwanted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

const timeLimitOf = (init: FetchWithTimeoutInit): FetchTimeout =>
  init.timeout ?? { type: "total", ms: init.timeoutMs };

/** Closes an answer nobody reads; failing to says nothing about the request. */
const close = async ({ body }: Response): Promise<void> => {
  await Promise.allSettled([body?.cancel()]);
};

const sendForMember =
  (send: SendRequest): SendRequest =>
  async (input, init) => {
    const request = {
      credentials: "include" as const,
      ...init,
      redirect: "error" as const,
    };
    const sender = request.credentials === "omit" ? null : readPageMember();
    // A stream is read once, so it is never sent again.
    if (sender === null || request.body instanceof ReadableStream) {
      return await send(input, request);
    }
    // A Request's body is read once too: this copy keeps it for a second send.
    const again =
      input instanceof Request && input.body !== null ? input.clone() : input;
    const startedAt = performance.now();
    const limit = timeLimitOf(request);
    const timeLeft = () =>
      Math.max(0, limit.ms - (performance.now() - startedAt));
    const response = await send(input, request);
    if (!response.headers.has(SESSION_REFUSED_HEADER)) {
      return response;
    }
    const read = waitWhileWanted(readMemberAfterChanges(), {
      signals: [
        ...(request.signal === undefined ? [] : [request.signal]),
        ...(input instanceof Request ? [input.signal] : []),
      ],
      timeoutMs: timeLeft(),
    });
    const [settled] = await Promise.allSettled([read]);
    if (settled.status === "rejected") {
      await close(response);
    }
    const member = await read;
    if (
      member?.userId !== sender.userId ||
      member.organizationId !== sender.organizationId
    ) {
      return response;
    }
    // Sent first: what the browser holds now is what was just read. The policy
    // stays the caller's: a limit on the headers never cuts a long answer.
    const [answer] = await Promise.all([
      send(again, { ...request, timeout: { ...limit, ms: timeLeft() } }),
      close(response),
    ]);
    return answer;
  };

export const sessionFetch = sendForMember(fetchWithTimeout);

/** {@link sessionFetch} for a request that may replace the session. */
export const sessionChangeFetch = sendForMember(sendSessionChange);
