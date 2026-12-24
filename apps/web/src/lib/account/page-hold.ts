import type { PageMember } from "@stll/api-contract/page-member";
import { withTimeout } from "@stll/concurrency/with-timeout";

import { isSameMember, readPageMember } from "@/lib/account/page-member";

/**
 * Whether this page follows the browser's session to another organization.
 *
 * All tabs share one session. When another tab opens another organization,
 * this one follows once it reads the session again, and its page goes. A write
 * the server refused for that reason may carry what the person typed, so from
 * then on the page stays: it keeps showing its member until that organization
 * is open again, or the person goes on to another page.
 *
 * The page is held where it reads its session (`readSessionForPage`):
 * everything that asks who is signed in keeps hearing of the page's member.
 */
type PageHold = {
  /** `checking` until the session read after the refusal says who is in. */
  readonly phase: "checking" | "held";
  readonly member: PageMember;
};

export type PageHoldChange =
  | { readonly type: "held"; readonly member: PageMember }
  /** The page's organization is open in the browser again. */
  | { readonly type: "reopened" }
  /** The page is on its way out. */
  | { readonly type: "left" };

type PageHoldListener = (change: PageHoldChange) => void;

/**
 * Whether the page itself moves to another session: this tab opens another
 * organization (`asked` until the server agreed), or the person leaves a held
 * page. The next session read then decides what it shows.
 */
type PageMove = "none" | "asked" | "under-way";

/** The page of this tab; without one, nothing is held. */
type HoldablePage = {
  /** Reads the session the page goes by again. */
  readonly readSession: () => Promise<unknown>;
  /** Whether it is a sign-in or onboarding step, which follows the session. */
  readonly isAuthFlowPage: () => boolean;
};

let holdable: HoldablePage | null = null;
let hold: PageHold | null = null;
let move: PageMove = "none";
let refusals = 0;
const listeners = new Set<PageHoldListener>();

const tell = (change: PageHoldChange) => {
  for (const listener of listeners) {
    listener(change);
  }
};

/** Installs the tab's page, or takes it away together with its hold. */
export const setHoldablePage = (page: HoldablePage | null): void => {
  holdable = page;
  hold = null;
  move = "none";
};

/** Tells of each change; returns the unsubscribe. */
export const subscribeToPageHold = (
  listener: PageHoldListener,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const endHold = (type: "reopened" | "left") => {
  if (hold !== null) {
    hold = null;
    tell({ type });
  }
};

const confirmHold = () => {
  if (hold?.phase === "checking") {
    const { member } = hold;
    hold = { phase: "held", member };
    tell({ type: "held", member });
  }
};

/** Whether requests for `member` come from a page that is held. */
export const isPageHeldFor = (member: PageMember): boolean =>
  hold?.phase === "held" && isSameMember(hold.member, member);

type PageRefusal = {
  /** The member the refused request named. */
  readonly member: PageMember;
  readonly request: "read" | "write";
};

/**
 * The server refused a request because its page shows `member` and the session
 * does not. Answers whether the page reads its session now
 * (`settlePageRefusal`): after a write it is held, after a read it follows.
 */
export const takePageRefusal = ({ member, request }: PageRefusal): boolean => {
  if (
    holdable === null ||
    hold !== null ||
    move !== "none" ||
    member.organizationId === null ||
    !isSameMember(readPageMember(), member) ||
    holdable.isAuthFlowPage()
  ) {
    return false;
  }
  if (request === "write") {
    refusals += 1;
    hold = { phase: "checking", member };
  }
  return true;
};

/** Ends the hold of a page whose member is no longer `shown`. */
export const holdPageOnlyFor = (shown: PageMember | null): void => {
  if (hold !== null && !isSameMember(hold.member, shown)) {
    endHold("left");
  }
};

/** Reads the session after a refusal, so that the page is held or moves on. */
export const settlePageRefusal = async ({
  member,
  request,
}: PageRefusal): Promise<void> => {
  const isOpen = () =>
    request === "write"
      ? hold?.phase === "checking"
      : hold === null && isSameMember(readPageMember(), member);
  // The first read may join one that left before the refusal.
  for (let reads = 0; reads < 2 && isOpen(); reads += 1) {
    await Promise.allSettled([holdable?.readSession()]);
  }
  if (request === "write") {
    // Without a read, the server's refusal is all there is to go by.
    confirmHold();
  }
};

/** Sends this tab's own request to open another organization or to sign out. */
export const sendPageMove = async (
  send: () => Promise<Response>,
): Promise<Response> => {
  move = "asked";
  const sent = send();
  const [answer] = await Promise.allSettled([sent]);
  move =
    answer.status === "fulfilled" && answer.value.ok ? "under-way" : "none";
  return await sent;
};

/** The person goes on to another page, which the session decides again. */
export const leaveHeldPage = (): void => {
  if (hold !== null) {
    move = "under-way";
    endHold("left");
  }
};

/** Has the session read before the next page asks who is signed in. */
export const finishPageMove = async (): Promise<void> => {
  if (move === "under-way") {
    // A read that fails leaves the page's member; the next page asks again.
    await Promise.allSettled([holdable?.readSession()]);
  }
};

/**
 * The writes this page has under way. A read that finds another organization
 * waits for their answers: a refused one holds the page, and one that ran is
 * still shown as done.
 */
const writesUnderWay = new Set<Promise<undefined>>();

/** Counts a write as under way until the returned function is called. */
export const startPageWrite = (): (() => void) => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  writesUnderWay.add(promise);
  return () => {
    writesUnderWay.delete(promise);
    resolve(undefined);
  };
};

const writesAnswered = async (timeoutMs: number): Promise<void> => {
  await Promise.allSettled([
    withTimeout(
      async (signal) => {
        while (writesUnderWay.size > 0 && !signal.aborted) {
          // One that starts meanwhile is waited for too.
          await Promise.allSettled(writesUnderWay);
        }
      },
      { label: "page-writes", timeoutMs },
    ),
  ]);
};

type StoredSession = {
  readonly user: { readonly id: string };
  readonly session: {
    readonly activeOrganizationId?: string | null | undefined;
  };
};

/** The member a session stands for. */
export const memberOfSession = ({
  user,
  session,
}: StoredSession): PageMember => ({
  userId: user.id,
  organizationId: session.activeOrganizationId ?? null,
});

type ReadSessionForPageOptions<TSession extends StoredSession> = {
  read: () => Promise<TSession | null>;
  /** The session the page shows. */
  shown: () => TSession | null | undefined;
  /** Ends the wait for this page's writes. */
  waitLimitMs: number;
};

/** Reads the session and answers with the one the page goes by from here. */
export const readSessionForPage = async <TSession extends StoredSession>({
  read,
  shown,
  waitLimitMs,
}: ReadSessionForPageOptions<TSession>): Promise<TSession | null> => {
  const refusalsBefore = refusals;
  const moveBefore = move;
  const found = await read();
  const current = shown() ?? null;
  const page = current === null ? null : memberOfSession(current);
  const isShown =
    found !== null &&
    page !== null &&
    isSameMember(memberOfSession(found), page);
  const moves = move !== "none";
  // A read from before the move may still find the member the page shows.
  if (move === "under-way" && (moveBefore === move || !isShown)) {
    move = "none";
  }
  if (isShown) {
    // A read from before the refusal says nothing about it.
    if (moves || refusals === refusalsBefore) {
      endHold("reopened");
    }
    return found;
  }
  if (
    moves ||
    found === null ||
    page === null ||
    page.organizationId === null ||
    page.userId !== found.user.id
  ) {
    endHold("left");
    return found;
  }
  await writesAnswered(waitLimitMs);
  if (hold === null || !isSameMember(hold.member, page)) {
    return found;
  }
  confirmHold();
  return current;
};
