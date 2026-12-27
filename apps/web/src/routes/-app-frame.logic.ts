import { panic } from "better-result";

import { SESSION_END } from "../lib/account/session-owner";
import type { AuthQueryOwner } from "../lib/account/session-owner";
import { APP_FRAME_SCOPE } from "./-app-frame-scope";
import type { AppFrameScope } from "./-app-frame-scope";

/**
 * Which frame the root renders around the matched routes.
 *
 * - `member`: the signed-in app frame (sidebar, inspector, chat providers).
 * - `public`: the shell for visitors without an account.
 * - `checking`: a neutral skeleton while the session is still being read;
 *   neither frame mounts, so nothing fetches.
 * - `neutral`: the same skeleton around a page that shows the same to every
 *   visitor (a published catalogue entry), so it renders, on the server too,
 *   before the visitor is known; also around a redirect into the member
 *   frame, which shows its target's pending view there.
 * - `auth`: the shared sign-in header, introduction and form column.
 * - `none`: the page is one of its own (consent, an invoice link, …), so
 *   the root adds nothing.
 * - `shell`: the layout renders the workspace shell itself (public law, …).
 *   The root adds nothing either, and until that shell is drawn, what stands
 *   in its place has the main landmark.
 * - `unresolved`: the frame depends on who is visiting; read the session and
 *   ask again with `audience`.
 */
export type AppFrame =
  | "auth"
  | "none"
  | "shell"
  | "member"
  | "public"
  | "checking"
  | "neutral"
  | "unresolved";

/** Who is visiting, as far as the frame is concerned. A member has a
 *  session and an active organization; anyone else is anonymous, and a
 *  session that could not be read is `unavailable`. */
export type AppFrameAudience =
  "checking" | "anonymous" | "unavailable" | "member";

// Pages that show the same to every visitor: published catalogue entries.
const VISITOR_INDEPENDENT_ROUTE_IDS: readonly string[] = [
  "/knowledge/templates_/catalogue/$packId/$templateId",
  "/knowledge/tools_/$entry",
  "/knowledge/tools_/contribute",
];

type SelectAppFrameInput = {
  scope: AppFrameScope;
  /** Ids of the matched routes, root first. */
  routeIds: readonly string[];
  /** Whether a matched route has put the signed-in user in its context. */
  hasRouteUser: boolean;
  /** Whether Knowledge is readable without an account. */
  publicKnowledge: boolean;
  /** Who is visiting; `undefined` until the session has been asked for. */
  audience?: AppFrameAudience | undefined;
  /**
   * For a leaf route that only redirects, the frame of the page it leads to
   * (`leafRedirectFrameScope`); `undefined` for a leaf with its own page.
   */
  redirectScope?: AppFrameScope | undefined;
};

export const selectAppFrame = ({
  scope,
  routeIds,
  hasRouteUser,
  publicKnowledge,
  audience,
  redirectScope,
}: SelectAppFrameInput): AppFrame => {
  switch (scope) {
    case APP_FRAME_SCOPE.auth:
      return "auth";
    case APP_FRAME_SCOPE.none:
      if (redirectScope === APP_FRAME_SCOPE.auth) {
        return "auth";
      }
      // A route that only redirects into the signed-in app (the root, which
      // sends a member to the chat) shows the member frame's skeleton around
      // its target's pending view while it runs: the frame the page lands
      // in, not a bare step before it. No frame mounts, so nothing is read
      // for a visitor it then sends to sign in.
      return redirectScope === APP_FRAME_SCOPE.member ? "neutral" : "none";
    case APP_FRAME_SCOPE.shell:
      return "shell";
    case APP_FRAME_SCOPE.member:
      return hasRouteUser ? "member" : "checking";
    case APP_FRAME_SCOPE.knowledge:
      if (!publicKnowledge) {
        return hasRouteUser ? "member" : "checking";
      }
      break;
    default:
      scope satisfies never;
      return panic(`Unhandled frame scope: ${String(scope)}`);
  }
  // Knowledge for everyone: the frame follows the session, and fails closed
  // while it is unknown.
  switch (audience) {
    case undefined:
      return "unresolved";
    case "checking":
      return routeIds.some((id) => VISITOR_INDEPENDENT_ROUTE_IDS.includes(id))
        ? "neutral"
        : "checking";
    // An unreadable session is not a member's: the visitors' shell shows only
    // what is published, and its sign-in is how the session recovers.
    case "anonymous":
    case "unavailable":
      return "public";
    case "member":
      return "member";
    default: {
      audience satisfies never;
      return panic(`Unhandled audience: ${String(audience)}`);
    }
  }
};

/**
 * Who the frame is shown to: a member's user and organization, or an
 * anonymous visitor. `null` while that is unknown, or where the frame does
 * not depend on it.
 */
export const frameVisitor = (
  frame: AppFrame,
  member: { userId: string; organizationId: string } | undefined,
): string | null => {
  switch (frame) {
    case "member":
      return member === undefined
        ? null
        : `member:${member.userId}:${member.organizationId}`;
    case "public":
      return "anonymous";
    case "checking":
    case "neutral":
    case "unresolved":
    case "auth":
    case "none":
    case "shell":
      return null;
    default: {
      frame satisfies never;
      return panic(`Unhandled frame: ${String(frame)}`);
    }
  }
};

/**
 * Whether the page has moved on to another visitor than the one its frame was
 * last shown to, so what the previous one read must go before the next frame
 * mounts. Only where Knowledge is open to visitors without an account: there
 * one page can outlive a session.
 */
export const visitorChanged = ({
  publicKnowledge,
  shownVisitor,
  visitor,
}: {
  publicKnowledge: boolean;
  shownVisitor: string | null;
  visitor: string | null;
}): boolean =>
  publicKnowledge &&
  visitor !== null &&
  shownVisitor !== null &&
  visitor !== shownVisitor;

/** Whose session the browser last read; `undefined` before the first read. */
type ObservedSessionOwner = AuthQueryOwner | undefined;

/**
 * The member the frame may show: the matched routes' user, unless the session
 * has moved on to another member or organization, or the person signed out.
 * The routes learn that only once their guards run again, and until then
 * everything in the frame would read for a member who is no longer here.
 *
 * A session that ended by itself keeps the frame: the person signs in from a
 * new tab and finds what they typed where they left it.
 */
export const resolveLiveMemberUser = <
  TUser extends { id: string; activeOrganizationId: string },
>(
  routeMemberUser: TUser | undefined,
  owner: ObservedSessionOwner,
): TUser | undefined => {
  if (routeMemberUser === undefined || owner === undefined) {
    return routeMemberUser;
  }
  if (owner.userId === null) {
    return owner.end === SESSION_END.signedOut ? undefined : routeMemberUser;
  }
  return owner.userId === routeMemberUser.id &&
    owner.organizationId === routeMemberUser.activeOrganizationId
    ? routeMemberUser
    : undefined;
};

type GuardedMatch = { readonly status: string; readonly context?: unknown };

/**
 * Whether a route's guard failed before any route named a member. The matched
 * routes then hold nothing but that failure, and its page has the retry that
 * runs the guards again; a loading picture in its place would wait for ever.
 */
export const failedBeforeMember = (
  matches: readonly GuardedMatch[],
  hasMember: (match: GuardedMatch) => boolean,
): boolean => {
  const failed = matches.findIndex(({ status }) => status === "error");
  return failed !== -1 && !matches.slice(0, failed).some(hasMember);
};
