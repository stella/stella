import { TaggedError } from "better-result";
import * as v from "valibot";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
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
  isPageHeldFor,
  sendPageMove,
  settlePageRefusal,
  startPageWrite,
  takePageRefusal,
} from "@/lib/account/page-hold";
import {
  isSameMember,
  pageMemberHeaders,
  readPageMember,
} from "@/lib/account/page-member";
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
 * Each request names the member its page shows. When another organization is
 * open meanwhile, the server refuses it, and that refusal stands. After a
 * write the page is held as it is (`page-hold.ts`), and the person decides what
 * to send again.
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

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

type Outgoing = {
  input: Parameters<SendRequest>[0];
  request: FetchWithTimeoutInit;
  /** The member the request names; none without the cookie or a member. */
  sender: PageMember | null;
};

const outgoing = (
  input: Outgoing["input"],
  init: FetchWithTimeoutInit,
): Outgoing => {
  const request = { credentials: "include" as const, ...init };
  const page = request.credentials === "omit" ? null : readPageMember();
  if (page === null) {
    return { input, request, sender: null };
  }
  const headers = new Headers(
    request.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  // Work that outlasts its page names the member it was started for.
  const named = headers.get(PAGE_USER_HEADER);
  if (named !== null) {
    const organizationId = headers.get(PAGE_ORGANIZATION_HEADER);
    return { input, request, sender: { userId: named, organizationId } };
  }
  for (const [name, value] of Object.entries(pageMemberHeaders(page))) {
    headers.set(name, value);
  }
  return { input, request: { ...request, headers }, sender: page };
};

const isWrite = ({ input, request }: Outgoing): boolean => {
  const method =
    request.method ?? (input instanceof Request ? input.method : "GET");
  return !SAFE_METHODS.has(method.toUpperCase());
};

/**
 * What a refused request was for its page, or null when the page was not the
 * reason. The server knows its routes: a search is a POST that only reads.
 */
const pageRefusalOf = (
  { headers }: Response,
  sentAs: "read" | "write",
): "read" | "write" | null => {
  switch (headers.get(SESSION_REFUSED_HEADER)) {
    case SESSION_REFUSED_FOR_PAGE:
      return sentAs;
    case SESSION_REFUSED_FOR_PAGE_READ:
      return "read";
    default:
      return null;
  }
};

/** The server's own refusal, for a write a held page does not send. */
const heldPageAnswer = () =>
  Response.json(
    {
      code: PAGE_MEMBER_CHANGED_CODE,
      message: "Another organization is now open in this browser.",
    },
    {
      status: 412,
      headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
    },
  );

type SendAsMemberOptions = {
  send: SendRequest;
  out: Outgoing;
  sender: PageMember;
  /**
   * A write's own end, called early when the page reads its session for its
   * refusal: that read waits for the writes under way.
   */
  answered?: () => void;
};

const sendAsMember = async ({
  send,
  out: { input, request },
  sender,
  answered,
}: SendAsMemberOptions): Promise<Response> => {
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
  /** One send. The page hears of a refusal for it before the caller does. */
  const sendOnce: SendRequest = async (target, options) => {
    const response = await send(target, options);
    const refusedAs = pageRefusalOf(
      response,
      answered === undefined ? "read" : "write",
    );
    if (refusedAs === null) {
      return response;
    }
    const refusal = { member: sender, request: refusedAs };
    if (takePageRefusal(refusal)) {
      answered?.();
      await Promise.allSettled([waitForMember(settlePageRefusal(refusal))]);
    }
    return response;
  };
  // A stream is read once, so it is never sent again.
  if (request.body instanceof ReadableStream) {
    return await sendOnce(input, request);
  }
  // A Request's body is read once too: this copy keeps it for a second send.
  const again =
    input instanceof Request && input.body !== null ? input.clone() : input;
  const response = await sendOnce(input, request);
  if (response.headers.get(SESSION_REFUSED_HEADER) !== SESSION_REFUSED) {
    return response;
  }
  const read = waitForMember(readMemberAfterChanges());
  const [settled] = await Promise.allSettled([read]);
  if (settled.status === "rejected") {
    await close(response);
  }
  if (!isSameMember(await read, sender)) {
    return response;
  }
  // Sent first: what the browser holds now is what was just read. The policy
  // stays the caller's: a limit on the headers never cuts a long answer.
  const [answer] = await Promise.all([
    sendOnce(again, { ...request, timeout: { ...limit, ms: timeLeft() } }),
    close(response),
  ]);
  return answer;
};

type SendForMemberOptions = {
  /** What becomes of a write while the page is held. */
  whileHeld: "refuse" | "send";
};

const sendForMember =
  (send: SendRequest, { whileHeld }: SendForMemberOptions): SendRequest =>
  async (input, init) => {
    const out = outgoing(input, init);
    const { sender } = out;
    if (sender === null) {
      return await send(input, out.request);
    }
    if (!isWrite(out)) {
      return await sendAsMember({ send, out, sender });
    }
    if (whileHeld === "refuse" && isPageHeldFor(sender)) {
      return heldPageAnswer();
    }
    const answered = startPageWrite();
    try {
      return await sendAsMember({ send, out, sender, answered });
    } finally {
      answered();
    }
  };

export const sessionFetch = sendForMember(fetchWithTimeout, {
  whileHeld: "refuse",
});

/** {@link sessionFetch} for a request that may replace the session. */
export const sessionChangeFetch = sendForMember(sendSessionChange, {
  whileHeld: "refuse",
});

/**
 * {@link sessionChangeFetch} for a request by which the page itself moves to
 * another session: opening another organization, or signing out. A held page
 * sends it too, as opening its own organization again is one.
 */
export const pageMoveFetch = sendForMember(
  async (input, init) =>
    await sendPageMove(async () => await sendSessionChange(input, init)),
  { whileHeld: "send" },
);
