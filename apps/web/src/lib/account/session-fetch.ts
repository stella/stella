import { TaggedError } from "better-result";
import * as v from "valibot";

import type { PageMember } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED,
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { fetchWithTimeout } from "@stll/fetch";
import type { FetchTimeout, FetchWithTimeoutInit } from "@stll/fetch";

import { AUTH_REQUEST_TIMEOUT_MS, sessionReadUrl } from "@/boot-prefetch";
import {
  followRefusedSession,
  readPageMember,
  sendPageMove,
  settlePageRefusal,
} from "@/lib/account/page-document";
import { isSameMember, pageMemberHeaders } from "@/lib/account/page-member";
import { duringPageWork } from "@/lib/account/page-work";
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
 * Each request names the member its document belongs to
 * (`page-document.ts`). The server refuses it while the browser has another
 * organization open; the page then stays as it is, and the person decides what
 * to send again.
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

const readStoredSession = async (): Promise<Response> =>
  await fetchWithTimeout(
    `${sessionReadUrl(browserAuthBaseUrl())}?disableCookieCache=true`,
    {
      credentials: "include",
      redirect: "error",
      timeout: { type: "total", ms: AUTH_REQUEST_TIMEOUT_MS },
    },
  );

/**
 * Whether the server says that the browser's session is no longer stored.
 * Finding nobody is not enough. A failed read rejects.
 */
export const isStoredSessionGone = async (): Promise<boolean> => {
  await sessionChangesSettled();
  const response = await readStoredSession();
  await close(response);
  return response.headers.get(SESSION_REFUSED_HEADER) === SESSION_REFUSED;
};

/** The member the browser's cookies stand for now. A failed read rejects. */
const readSignedInMember = async (): Promise<PageMember | null> => {
  const response = await readStoredSession();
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

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

type Outgoing = {
  input: Parameters<SendRequest>[0];
  request: FetchWithTimeoutInit;
  sentAs: "read" | "write" | "send";
  /** The member the request names; none without the cookie or a claim. */
  sender: PageMember | null;
};

const sentAsOf = (
  input: Outgoing["input"],
  init: FetchWithTimeoutInit,
): Outgoing["sentAs"] => {
  const method =
    init.method ?? (input instanceof Request ? input.method : "GET");
  return SAFE_METHODS.has(method.toUpperCase()) ? "read" : "write";
};

const outgoing = (
  input: Outgoing["input"],
  init: FetchWithTimeoutInit,
  sentAs = sentAsOf(input, init),
): Outgoing => {
  const request = {
    credentials: "include" as const,
    ...init,
    redirect: "error" as const,
  };
  const page = request.credentials === "omit" ? null : readPageMember();
  if (page === null) {
    return { input, request, sentAs, sender: null };
  }
  const headers = new Headers(
    request.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  for (const [name, value] of Object.entries(pageMemberHeaders(page))) {
    headers.set(name, value);
  }
  return { input, request: { ...request, headers }, sentAs, sender: page };
};

/**
 * What a refused request was for its page, or null when the page was not the
 * reason. The server knows its routes: a search is a POST that only reads.
 */
const pageRefusalOf = (
  { headers }: Response,
  sentAs: Outgoing["sentAs"],
): Outgoing["sentAs"] | null => {
  const refused = headers.get(SESSION_REFUSED_HEADER);
  if (refused === SESSION_REFUSED_FOR_PAGE) {
    return sentAs;
  }
  return refused === SESSION_REFUSED_FOR_PAGE_READ ? "read" : null;
};

type SendAsMemberOptions = {
  send: SendRequest;
  out: Outgoing;
  sender: PageMember;
};

const sendAsMember = async ({
  send,
  out,
  sender,
}: SendAsMemberOptions): Promise<Response> => {
  const { input, request } = out;
  const startedAt = performance.now();
  const limit = timeLimitOf(request);
  const timeLeft = () =>
    Math.max(0, limit.ms - (performance.now() - startedAt));
  const waitForMember = async <T>(shared: Promise<T>): Promise<T> =>
    await waitWhileWanted(shared, {
      signals: [
        ...(request.signal === undefined ? [] : [request.signal]),
        ...(input instanceof Request ? [input.signal] : []),
      ],
      timeoutMs: timeLeft(),
    });
  /** Whether the page's organization is open again. The page hears of a
   *  refusal before the caller does. */
  const isPageReopened = async (response: Response): Promise<boolean> => {
    const refused = pageRefusalOf(response, out.sentAs);
    if (refused === null) {
      return false;
    }
    const [settled] = await Promise.allSettled([
      waitForMember(settlePageRefusal(refused)),
    ]);
    return settled.status === "fulfilled" && settled.value === "reopened";
  };
  // A stream is read once, so it is never sent again.
  if (request.body instanceof ReadableStream) {
    const response = await send(input, request);
    await isPageReopened(response);
    return response;
  }
  // A Request's body is read once too: this copy keeps it for a second send.
  const again =
    input instanceof Request && input.body !== null ? input.clone() : input;
  const response = await send(input, request);
  if (!(await isPageReopened(response))) {
    if (response.headers.get(SESSION_REFUSED_HEADER) !== SESSION_REFUSED) {
      return response;
    }
    const read = waitForMember(readMemberAfterChanges());
    const [settled] = await Promise.allSettled([read]);
    if (settled.status === "rejected") {
      await close(response);
    }
    const found = await read;
    if (!isSameMember(found, sender)) {
      followRefusedSession(found);
      return response;
    }
  }
  // Sent first: what the browser holds now is what was just read. The policy
  // stays the caller's: a limit on the headers never cuts a long answer.
  const [answer] = await Promise.all([
    send(again, { ...request, timeout: { ...limit, ms: timeLeft() } }),
    close(response),
  ]);
  await isPageReopened(answer);
  return answer;
};

const sendForMember = async (
  send: SendRequest,
  out: Outgoing,
): Promise<Response> =>
  out.sender === null
    ? await send(out.input, out.request)
    : await sendAsMember({ send, out, sender: out.sender });

/** A write counts as under way until its answer begins (`page-work.ts`). */
const sendCounted =
  (send: SendRequest, action?: "send"): SendRequest =>
  async (input, init) => {
    const out = outgoing(input, init);
    if (action && out.sentAs === "write") {
      out.sentAs = action;
    }
    if (out.sentAs === "read") {
      return await sendForMember(send, out);
    }
    return await duringPageWork(
      "write",
      async () => await sendForMember(send, out),
      { isDone: ({ ok }) => ok },
    );
  };

export const sessionFetch = sendCounted(fetchWithTimeout);

/** Chat identifies its command at the call site. Reads and replay still use the same path. */
export const chatCommandFetch = sendCounted(fetchWithTimeout, "send");

/**
 * {@link sessionFetch} for a file the server prepares, whatever its method: a
 * POST may name what goes into it, and still stores nothing. Whoever reads the
 * file counts it as a download.
 */
export const sessionDownloadFetch: SendRequest = async (input, init) =>
  await sendForMember(fetchWithTimeout, outgoing(input, init, "read"));

/** {@link sessionFetch} for a request that may replace the session. */
export const sessionChangeFetch = sendCounted(sendSessionChange);

/**
 * {@link sessionChangeFetch} for a request by which the page itself moves to
 * another session: opening another organization, or signing out. It is sent
 * once the page has nothing else under way, so it does not count itself.
 */
export const pageMoveFetch: SendRequest = async (input, init) =>
  await sendForMember(
    async (target, options) =>
      await sendPageMove(async () => await sendSessionChange(target, options)),
    outgoing(input, init),
  );
