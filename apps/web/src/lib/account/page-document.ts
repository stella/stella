import { panic } from "better-result";

import type { PageMember } from "@stll/api-contract/page-member";

import { isSameMember } from "@/lib/account/page-member";
import { detached } from "@/lib/detached";

/**
 * The member this document belongs to.
 *
 * The first page outside the sign-in and onboarding steps that finds a member
 * with an open organization claims the document for them, once. Every request
 * of the document names that member until it is gone: nothing here replaces
 * them, so another member always means a new document.
 *
 * When the browser opens another organization, the page is held: it keeps
 * showing its member until that organization is open again, or the person goes
 * on to another page, which loads as a new document. A page whose person has no
 * organization open any more is held too, but it stays only while it has text
 * of theirs to copy: that is asked each time the page could go.
 */
type RefusedAs =
  /** A save was refused. */
  | "save-refused"
  | "send-refused"
  /** Nothing was being saved. */
  | "elsewhere";

type PageHold =
  | {
      readonly reason: RefusedAs;
      /** The organization the browser has open; null until it was read. */
      readonly otherOrganizationId: string | null;
    }
  /** The person has no organization open. */
  | { readonly reason: "no-organization" };

type Shown = { readonly status: "shown"; readonly member: PageMember };
type Held = {
  readonly status: "held";
  readonly member: PageMember;
  readonly hold: PageHold;
  /** `untold` while nothing is typed that the person could lose. */
  readonly notice: "told" | "untold";
};

type DocumentPage =
  | { readonly status: "unclaimed" }
  | Shown
  /** A request was refused; the session read after it decides. */
  | {
      readonly status: "checking";
      readonly member: PageMember;
      readonly refused: RefusedAs;
      readonly settled: Promise<void>;
    }
  | Held
  /** This tab asked to open another organization or to sign out. */
  | {
      readonly status: "moving";
      readonly member: PageMember;
      /** What the page is again when the server says no. */
      readonly back: Shown | Held;
    }
  /** The next page loads as a new document. */
  | {
      readonly status: "leaving";
      readonly member: PageMember;
      /** The page that is still to finish its step, if any. */
      readonly step: string | null;
    };

export type PageHoldChange =
  | ({ readonly type: "held"; readonly member: PageMember } & PageHold)
  /** Held for text that may still be typed; until then the page may go. */
  | { readonly type: "emptied" }
  /** The page's organization is open in the browser again. */
  | { readonly type: "reopened" }
  /** The page is on its way out. */
  | { readonly type: "left" };

/** What the state asks of the tab. */
type PageHost = {
  /** Reads the session the page goes by again. */
  readonly readSession: () => Promise<unknown>;
  /** The path of a sign-in or onboarding step on screen; null elsewhere. */
  readonly authFlowStep: () => string | null;
  /** Loads `href` as a new document; does not settle while that replaces
   *  this one. */
  readonly openDocument: (href: string) => Promise<void>;
  /** Whether the page holds text the person typed that is not stored. */
  readonly isTypedTextHeld: () => boolean;
};

const UNCLAIMED = { status: "unclaimed" } as const;

let page: DocumentPage = UNCLAIMED;
let host: PageHost | null = null;
type PageHoldListener = (change: PageHoldChange) => void;

let listeners: readonly PageHoldListener[] = [];

const tell = (change: PageHoldChange) => {
  for (const listener of listeners) {
    listener(change);
  }
};

/** Installs the tab, or takes it away together with the document's state. */
export const setPageHost = (next: PageHost | null): void => {
  host = next;
  page = UNCLAIMED;
};

/** Tells of each change; returns the unsubscribe. */
export const subscribeToPageHold = (
  listener: PageHoldListener,
): (() => void) => {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((other) => other !== listener);
  };
};

/**
 * The member the requests of the document name; null while nobody claimed it.
 * A sign-in or onboarding step that finishes in a document on its way out
 * belongs to whoever takes it, so it names nobody.
 */
export const readPageMember = (): PageMember | null => {
  switch (page.status) {
    case "unclaimed":
      return null;
    case "leaving":
      return page.step === null ? page.member : null;
    case "shown":
    case "checking":
    case "held":
    case "moving":
      return page.member;
    default:
      page satisfies never;
      return panic(`Unhandled page: ${String(page)}`);
  }
};

/** A pending departure belongs only to the hold that offered it. */
export const currentPageHold = () =>
  page.status === "held" ? page.hold : null;

export const isPageHeld = (): boolean => currentPageHold() !== null;

type PagePath = { readonly pathname: string };

/** Whether the move leaves a held page, whose open work is asked about as a
 *  whole. */
export const isLeavingHeldPage = (from: PagePath, to: PagePath): boolean => {
  tellOfTypedText();
  return isPageHeld() && from.pathname !== to.pathname;
};

const isHeldWithoutText = (): boolean =>
  currentPageHold()?.reason === "no-organization" &&
  host?.isTypedTextHeld() !== true;

/** Whether whatever comes after the page on screen is a new document. */
export const isDocumentEnding = (): boolean => {
  tellOfTypedText();
  return page.status === "leaving" || isHeldWithoutText();
};

/** Whether a page at `pathname` has to load as a new document. */
export const isNewDocumentAt = (pathname: string): boolean => {
  tellOfTypedText();
  return page.status === "leaving"
    ? page.step !== pathname
    : isHeldWithoutText();
};

/**
 * Claims the document for a member. Only the first claim counts, and a member
 * without an open organization has none to make.
 */
export const claimPage = (member: PageMember | null): void => {
  if (
    page.status === "unclaimed" &&
    host !== null &&
    member !== null &&
    member.organizationId !== null &&
    host.authFlowStep() === null
  ) {
    page = { status: "shown", member };
  }
};

const holdPage = (member: PageMember, hold: PageHold) => {
  page = { status: "held", member, hold, notice: "told" };
  tell({ type: "held", member, ...hold });
};

const NO_ORGANIZATION = { reason: "no-organization" } as const;

const holdWithoutOrganization = (member: PageMember) => {
  if (host?.isTypedTextHeld() === true) {
    holdPage(member, NO_ORGANIZATION);
    return;
  }
  page = { status: "held", member, hold: NO_ORGANIZATION, notice: "untold" };
  tell({ type: "emptied" });
};

/** The notice comes with the first text the page would keep. */
const tellOfTypedText = () => {
  if (
    page.status === "held" &&
    page.notice === "untold" &&
    host?.isTypedTextHeld() === true
  ) {
    holdPage(page.member, page.hold);
  }
};

const showPage = (member: PageMember) => {
  const wasHeld = page.status !== "shown" && page.status !== "checking";
  page = { status: "shown", member };
  if (wasHeld) {
    tell({ type: "reopened" });
  }
};

const leavePage = (member: PageMember, step: string | null) => {
  page = { status: "leaving", member, step };
  tell({ type: "left" });
};

const settleRefusal = async (): Promise<void> => {
  await Promise.allSettled([host?.readSession()]);
  if (page.status === "checking") {
    // Without a read, the server's refusal is all there is to go by.
    holdPage(page.member, {
      reason: page.refused,
      otherOrganizationId: null,
    });
  }
};

type RefusedPage =
  /** The page's organization is open again: the request may be sent again. */
  | "reopened"
  /** The refusal stands. */
  | "stands";

/**
 * The server refused a request because the browser's session has another
 * organization open. Answers once the page knows what that means for it.
 */
export const settlePageRefusal = async (
  request: "read" | "write" | "send",
): Promise<RefusedPage> => {
  const refused: RefusedAs = (
    {
      read: "elsewhere",
      write: "save-refused",
      send: "send-refused",
    } as const
  )[request];
  switch (page.status) {
    case "shown": {
      if (host === null) {
        return "stands";
      }
      if (host.authFlowStep() !== null) {
        return "stands";
      }
      const settled = Promise.resolve().then(settleRefusal);
      page = { status: "checking", member: page.member, refused, settled };
      await settled;
      break;
    }
    case "checking": {
      const { member, settled } = page;
      if (request !== "read") {
        page = { status: "checking", member, refused, settled };
      }
      await settled;
      break;
    }
    case "held":
      tellOfTypedText();
      // Reads keep the last refused action. Never offer a return to a closed organization.
      if (
        request !== "read" &&
        page.hold.reason !== "no-organization" &&
        page.hold.reason !== refused
      ) {
        holdPage(page.member, { ...page.hold, reason: refused });
      }
      return "stands";
    case "unclaimed":
    case "moving":
    case "leaving":
      return "stands";
    default:
      page satisfies never;
      return panic(`Unhandled page: ${String(page)}`);
  }
  return pageNow().status === "shown" ? "reopened" : "stands";
};

// Read through a call: what is awaited meanwhile replaces the state.
const pageNow = (): DocumentPage => page;

/** Sends this tab's own request to open another organization or to sign out. */
export const sendPageMove = async (
  send: () => Promise<Response>,
): Promise<Response> => {
  if (page.status === "unclaimed" || page.status === "leaving") {
    return await send();
  }
  if (page.status !== "moving") {
    const { member } = page;
    page = {
      status: "moving",
      member,
      back: page.status === "held" ? page : { status: "shown", member },
    };
  }
  const sent = send();
  const [answer] = await Promise.allSettled([sent]);
  const left = pageNow();
  if (left.status === "moving") {
    page =
      answer.status === "fulfilled" && answer.value.ok
        ? { status: "leaving", member: left.member, step: authFlowStep() }
        : left.back;
  }
  if (answer.status === "fulfilled") {
    return answer.value;
  }
  // It may have run all the same; the session says which organization is open.
  detached(
    Promise.allSettled([host?.readSession()]),
    "page-document.unanswered-move",
  );
  return await sent;
};

const authFlowStep = (): string | null => host?.authFlowStep() ?? null;

/** Ends this document: `href` loads in its place. */
export const openNextDocument = async (href: string): Promise<void> => {
  if (page.status !== "unclaimed") {
    leavePage(page.member, null);
  }
  await host?.openDocument(href);
};

/** The person goes on to another page, which the session decides again. */
export const leaveHeldPage = (): void => {
  if (page.status === "held") {
    leavePage(page.member, null);
  }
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

/** What the page goes by after a read that found `member`. */
const followRead = (found: PageMember | null): "found" | "shown" => {
  if (!found) {
    if (page.status === "checking" || page.status === "held") {
      // Nobody is signed in, which the page's own requests hear next.
      showPage(page.member);
    }
    return "found";
  }
  claimPage(found);
  if (page.status === "unclaimed") {
    return "found";
  }
  const { member } = page;
  if (isSameMember(found, member)) {
    if (page.status !== "moving") {
      showPage(member);
    }
    return "found";
  }
  if (page.status === "leaving") {
    return "found";
  }
  if (page.status === "moving") {
    // The answer to the move decides, not a read beside it.
    return "shown";
  }
  const step = authFlowStep();
  if (step !== null || found.userId !== member.userId) {
    leavePage(member, step);
    return "found";
  }
  if (found.organizationId === null) {
    if (currentPageHold()?.reason === "no-organization") {
      tellOfTypedText();
    } else {
      holdWithoutOrganization(member);
    }
    return isHeldWithoutText() ? "found" : "shown";
  }
  const { organizationId: otherOrganizationId } = found;
  switch (page.status) {
    case "shown":
      holdPage(member, { reason: "elsewhere", otherOrganizationId });
      break;
    case "checking":
      holdPage(member, { reason: page.refused, otherOrganizationId });
      break;
    case "held":
      if (page.hold.reason === "no-organization") {
        holdPage(member, { reason: "elsewhere", otherOrganizationId });
      } else if (page.hold.otherOrganizationId !== otherOrganizationId) {
        holdPage(member, { reason: page.hold.reason, otherOrganizationId });
      }
      break;
    default:
      page satisfies never;
      return panic(`Unhandled page: ${String(page)}`);
  }
  return "shown";
};

type ReadSessionForPageOptions<TSession extends StoredSession> = {
  read: () => Promise<TSession | null>;
  /** The page's own session, as last read. */
  shown: () => TSession | null | undefined;
};

const choosing = (found: PageMember | null | undefined) =>
  found?.organizationId === null && found.userId === readPageMember()?.userId;

/** Whether the notice of a page without an organization is on screen. */
export const isChoosingOrganization = (): boolean =>
  currentPageHold()?.reason === "no-organization" &&
  page.status === "held" &&
  page.notice === "told";

/** A refusal can arrive before the other tab's signal. Use the same decision
 * for its fresh answer, including a later sign-out before the reload. */
export const followRefusedSession = (found: PageMember | null): void => {
  if (choosing(found) || currentPageHold()?.reason === "no-organization") {
    followRead(found);
  }
};

/** Reads that joined an answer from before a change ask again, at most twice. */
const MAX_READS = 3;

/** Reads the session and answers with the one the page goes by. */
export const readSessionForPage = async <TSession extends StoredSession>({
  read,
  shown,
}: ReadSessionForPageOptions<TSession>): Promise<TSession | null> => {
  let askedFor: DocumentPage;
  let found: TSession | null;
  let reads = 0;
  do {
    askedFor = page;
    // An answer counts for the page it was asked for.
    found = await read();
    reads += 1;
  } while (page !== askedFor && reads < MAX_READS);
  return followRead(found && memberOfSession(found)) === "shown"
    ? (shown() ?? found)
    : found;
};
