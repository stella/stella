import { hashKey } from "@tanstack/react-query";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";

import { publicKnowledgeKeys } from "@/features/knowledge/public/public-knowledge-keys";
import {
  captureSessionQueryOwner,
  endAuthQueryOwner,
  hasCurrentAuthQueryOwner,
  isAuthBootstrapQuery,
  markAuthBootstrapQueryOwner,
  observeAuthQueryOwner,
} from "@/lib/account/auth-query-owner";
import type { NextDocumentFor } from "@/lib/account/document-load";
import { isDocumentEnding, isNewDocumentAt } from "@/lib/account/page-document";
import { releaseClientKeyedState } from "@/lib/account/query-client-state";
import { SESSION_END } from "@/lib/account/session-owner";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { memberKnowledgeKeys } from "@/lib/knowledge/knowledge-cache";
import { isAuthFlowPathname } from "@/lib/redirect";
import { organizationListKey } from "@/lib/resource-query-roots.logic";

/**
 * The client cache holds what one signed-in member read. A document belongs to
 * one member (`page-document.ts`), so any other one loads as a new document. When a session read
 * reports a different member than the one the cache was filled for, the
 * cache starts over at once, keeping only the session just read, and the
 * page loads again as a new document: right away, or on leaving the sign-in
 * and onboarding pages. The same member signing in again keeps it.
 *
 * A session that ends by itself leaves the member's page on screen, with what
 * the person typed there. What that page reads stays with it, or it would load
 * again and lose the text, and goes in the step that takes the page away. A
 * sign-out takes both at once.
 */

type ReloadDocumentAt = (
  href: string,
  options: {
    shown: string | undefined;
    onStay: () => void;
    nextFor: NextDocumentFor;
  },
) => void;

/** How each client's page loads as a new document. */
const documentLoaders = new WeakMap<QueryClient, ReloadDocumentAt>();
/** The address of the page this document shows. */
const shownPages = new WeakMap<QueryClient, string>();
/** The page a person kept when a new document was to replace it. */
const keptPages = new WeakMap<QueryClient, string>();
/** Clients that read another user's session than the one before. */
const userChanged = new WeakSet<QueryClient>();

const nextDocumentFor = (queryClient: QueryClient): NextDocumentFor =>
  userChanged.has(queryClient) ? "another-person" : "same-person";

const isSessionQuery = ({ queryHash }: Pick<Query, "queryHash">) =>
  queryHash === hashKey(rootKeys.session);

const ANONYMOUS_VISITOR = "anonymous";
const memberVisitor = (userId: string, organizationId: string) =>
  `member:${userId}:${organizationId}`;

type TransitionPolicy = "organization" | "identity";
type TransitionState = {
  visitor: string;
  lastMember: string | undefined;
  pending: Promise<void>;
} & (
  | { phase: "settled" }
  | { phase: "awaiting-frame"; policy: TransitionPolicy }
  // The session ended under a member's page that is still on screen.
  | { phase: "kept"; keptFor: string }
);
const transitions = new WeakMap<QueryClient, TransitionState>();
/** The visitor whose page stays on screen when their session ends. */
const memberPages = new WeakMap<QueryClient, string>();
const authFlowPages = new WeakMap<QueryClient, () => boolean>();

const sessionVisitor = (session: unknown): string => {
  const userId = signedInUserId(session);
  if (userId === undefined) {
    return ANONYMOUS_VISITOR;
  }
  const organizationId =
    typeof session === "object" &&
    session !== null &&
    "session" in session &&
    typeof session.session === "object" &&
    session.session !== null &&
    "activeOrganizationId" in session.session &&
    typeof session.session.activeOrganizationId === "string"
      ? session.session.activeOrganizationId
      : "";
  return memberVisitor(userId, organizationId);
};

const hasPrefix = (query: Query, prefix: QueryKey) =>
  prefix.every((part, index) => query.queryKey[index] === part);

const memberIdentity = (visitor: string) =>
  visitor.startsWith("member:")
    ? visitor.slice(0, visitor.lastIndexOf(":"))
    : undefined;

const transitionPolicy = (
  current: TransitionState,
  visitor: string,
): TransitionPolicy =>
  memberIdentity(visitor) !== undefined &&
  (current.lastMember === undefined ||
    current.lastMember === memberIdentity(visitor))
    ? "organization"
    : "identity";

const cleanup = async (
  queryClient: QueryClient,
  predicate: (query: Query) => boolean,
) => {
  // Silent cancellation rejects the awaiting caller even on a refresh with
  // cached data. The default revert still returns mounted observers to idle.
  const pending = queryClient.cancelQueries({ predicate }, { silent: true });
  queryClient.removeQueries({ predicate });
  await pending;
};

const removedBy =
  (queryClient: QueryClient, policy: TransitionPolicy) => (query: Query) => {
    if (hasPrefix(query, publicKnowledgeKeys.all)) {
      return false;
    }
    if (policy === "organization") {
      return isAuthBootstrapQuery(query)
        ? !hasCurrentAuthQueryOwner(queryClient, query)
        : !hasPrefix(query, rootKeys.session);
    }
    return !isSessionQuery(query);
  };

/** Everything the client holds for the visitor it leaves. */
const leaveVisitor = async (
  queryClient: QueryClient,
  policy: TransitionPolicy,
) => {
  releaseClientKeyedState(queryClient);
  await cleanup(queryClient, removedBy(queryClient, policy));
};

const removeUnownedAuthQueries = (queryClient: QueryClient) => {
  queryClient.removeQueries({
    predicate: (query) =>
      isAuthBootstrapQuery(query) &&
      !hasCurrentAuthQueryOwner(queryClient, query),
  });
};

/** The member's page goes: nothing read for it stays, reads in flight included. */
const discardKeptPage = async (
  queryClient: QueryClient,
  { visitor, lastMember }: TransitionState,
) => {
  const pending = leaveVisitor(queryClient, "identity");
  transitions.set(queryClient, {
    visitor,
    lastMember,
    phase: "settled",
    pending,
  });
  await pending;
};

/**
 * The member whose page stayed on screen signed in again. The page keeps what
 * it shows until each of its reads has answered afresh; whatever no page
 * reads now goes.
 */
const refreshKeptPage = async (queryClient: QueryClient) => {
  const owner = captureSessionQueryOwner(queryClient);
  const replaced = removedBy(queryClient, "identity");
  const pending = cleanup(
    queryClient,
    (query) => replaced(query) && query.getObserversCount() === 0,
  );
  for (const query of queryClient.getQueryCache().findAll({
    predicate: isAuthBootstrapQuery,
  })) {
    markAuthBootstrapQueryOwner({
      queryClient,
      queryKey: query.queryKey,
      owner,
    });
  }
  // A read still under way was asked under the earlier session. One with no
  // answer yet would be waited for instead of asked again, so it ends here.
  const outdated = queryClient.cancelQueries(
    { predicate: replaced },
    { silent: true },
  );
  detached(
    queryClient.invalidateQueries({ predicate: replaced }),
    "session-cache.refresh-kept-page",
  );
  await Promise.all([pending, outdated]);
};

const observeAuthTransition = async (
  queryClient: QueryClient,
  refreshKnowledge = false,
) => {
  const owner = observeAuthQueryOwner(queryClient);
  const session: unknown = queryClient.getQueryData(sessionOptions.queryKey);
  const visitor = sessionVisitor(session);
  const current = transitions.get(queryClient);
  const signedOut =
    owner?.userId === null && owner.end === SESSION_END.signedOut;
  if (visitor === ANONYMOUS_VISITOR && current !== undefined) {
    if (current.phase === "kept") {
      if (signedOut) {
        await discardKeptPage(queryClient, current);
      }
      return;
    }
    if (!signedOut && memberPages.get(queryClient) === current.visitor) {
      transitions.set(queryClient, {
        visitor,
        lastMember: current.lastMember,
        phase: "kept",
        keptFor: current.visitor,
        pending: current.pending,
      });
      return;
    }
  }
  if (current?.phase === "kept" && current.keptFor === visitor) {
    const pending = refreshKeptPage(queryClient);
    transitions.set(queryClient, {
      visitor,
      lastMember: current.lastMember,
      phase: "settled",
      pending,
    });
    await pending;
    return;
  }
  removeUnownedAuthQueries(queryClient);
  if (
    visitor === ANONYMOUS_VISITOR &&
    !signedOut &&
    authFlowPages.get(queryClient)?.()
  ) {
    // Auth steps retain the working cache for a returning member, but no
    // member Knowledge or outstanding Knowledge read survives a null session.
    await cleanup(queryClient, (query) =>
      hasPrefix(query, memberKnowledgeKeys.all()),
    );
    return;
  }
  if (current === undefined) {
    transitions.set(queryClient, {
      visitor,
      lastMember: memberIdentity(visitor),
      phase: "settled",
      pending: Promise.resolve(),
    });
  } else if (current.visitor !== visitor) {
    const policy =
      current.phase === "awaiting-frame" && current.policy === "identity"
        ? "identity"
        : transitionPolicy(current, visitor);
    const pending = leaveVisitor(queryClient, policy);
    const lastMember = memberIdentity(visitor) ?? current.lastMember;
    // Sign-in and onboarding pages render no frame, so nothing read for the
    // previous visitor can be rebuilt after this pass. A second pass when the
    // next frame mounts would only cancel the reads its page's loaders started.
    transitions.set(
      queryClient,
      authFlowPages.get(queryClient)?.()
        ? { visitor, lastMember, phase: "settled", pending }
        : { visitor, lastMember, phase: "awaiting-frame", policy, pending },
    );
    await pending;
    return;
  } else {
    await current.pending;
  }
  if (refreshKnowledge) {
    await cleanup(queryClient, (query) =>
      hasPrefix(query, memberKnowledgeKeys.all()),
    );
  }
};

/** Refresh cleanup; completion of a frame change also requires its unmount barrier. */
export const settleAuthTransition = async (queryClient: QueryClient) => {
  await observeAuthTransition(queryClient, true);
};

/**
 * A member's page that outlives its session is on screen. The returned
 * function tells that it left; what an ended session let it keep goes then.
 */
export const showMemberPage = (
  queryClient: QueryClient,
  { userId, organizationId }: { userId: string; organizationId: string },
): (() => void) => {
  const visitor = memberVisitor(userId, organizationId);
  memberPages.set(queryClient, visitor);
  return () => {
    if (memberPages.get(queryClient) === visitor) {
      memberPages.delete(queryClient);
    }
    const current = transitions.get(queryClient);
    if (current?.phase === "kept" && current.keptFor === visitor) {
      detached(
        discardKeptPage(queryClient, current),
        "session-cache.page-left",
      );
    }
  };
};

/** Whether a member's page is on screen although their session has ended. */
export const hasKeptMemberPage = (queryClient: QueryClient): boolean =>
  transitions.get(queryClient)?.phase === "kept";

/**
 * The person signed out in another tab. This one knows without a read that
 * nobody is signed in, and lets go of the member's page and data.
 */
export const signOutOfTab = async (queryClient: QueryClient) => {
  const sessionRead = queryClient.cancelQueries(
    { queryKey: sessionOptions.queryKey, exact: true },
    { silent: true },
  );
  endAuthQueryOwner(queryClient);
  queryClient.setQueryData(sessionOptions.queryKey, null);
  await Promise.all([sessionRead, transitions.get(queryClient)?.pending]);
};

/** Called after the host has replaced the previous frame with its skeleton. */
export const resetAuthTransition = async (
  queryClient: QueryClient,
  visitor: string,
) => {
  const current = transitions.get(queryClient);
  if (current === undefined) {
    transitions.set(queryClient, {
      visitor,
      lastMember: memberIdentity(visitor),
      phase: "settled",
      pending: Promise.resolve(),
    });
    return;
  }
  if (current.visitor === visitor && current.phase === "settled") {
    await current.pending;
    return;
  }
  const policy =
    current.visitor === visitor && current.phase === "awaiting-frame"
      ? current.policy
      : transitionPolicy(current, visitor);
  // Observers may have rebuilt queries after the early session cleanup.
  // This pass is deliberately not deduplicated against that earlier pass.
  const pending = leaveVisitor(queryClient, policy);
  transitions.set(queryClient, {
    visitor,
    lastMember: memberIdentity(visitor) ?? current.lastMember,
    phase: "settled",
    pending,
  });
  await pending;
};

/**
 * The signed-in user's id in a cached session, if there is one.
 * Typed `unknown` on purpose: it reads the cached session as data.
 */
export const signedInUserId = (session: unknown): string | undefined =>
  typeof session === "object" &&
  session !== null &&
  "user" in session &&
  typeof session.user === "object" &&
  session.user !== null &&
  "id" in session.user &&
  typeof session.user.id === "string"
    ? session.user.id
    : undefined;

/** A queued document action must not write after an identity transition. */
export const isCurrentDocumentSession = (
  queryClient: QueryClient,
  expectedUserId: string | null,
): boolean => {
  if (userChanged.has(queryClient)) {
    return false;
  }
  const cached = queryClient.getQueryState(sessionOptions.queryKey);
  return (
    cached?.status !== "success" ||
    (signedInUserId(cached.data) ?? null) === expectedUserId
  );
};

type SessionCacheGuardOptions = {
  /** Whether the page on screen is a sign-in or onboarding step. */
  isAuthFlowPage: () => boolean;
  /** Loads the page on screen again as a new document. */
  reloadDocument: (nextFor: NextDocumentFor) => void;
  /** Loads `href` as a new document in place of the page at `shown`, and
   *  tells when the person stays with that one. */
  reloadDocumentAt: ReloadDocumentAt;
};

export const installSessionCacheGuard = (
  queryClient: QueryClient,
  {
    isAuthFlowPage,
    reloadDocument,
    reloadDocumentAt,
  }: SessionCacheGuardOptions,
) => {
  authFlowPages.set(queryClient, isAuthFlowPage);
  documentLoaders.set(queryClient, reloadDocumentAt);
  observeAuthQueryOwner(queryClient);
  removeUnownedAuthQueries(queryClient);
  const initial = queryClient.getQueryState(sessionOptions.queryKey);
  if (initial?.status === "success" && !transitions.has(queryClient)) {
    const visitor = sessionVisitor(initial.data);
    transitions.set(queryClient, {
      visitor,
      lastMember: memberIdentity(visitor),
      phase: "settled",
      pending: Promise.resolve(),
    });
  }
  // Kept once the session ends, so the next sign-in can be told apart.
  let cachedFor = signedInUserId(initial?.data);
  let sessionId = queryClient.getQueryData(sessionOptions.queryKey)?.session.id;
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") {
      return;
    }
    if (!isSessionQuery(event.query)) {
      return;
    }
    const session: unknown = event.query.state.data;
    const userId = signedInUserId(session);
    const nextSessionId = queryClient.getQueryData(sessionOptions.queryKey)
      ?.session.id;
    if (userId && cachedFor === userId && sessionId !== nextSessionId) {
      // The same person and organization may have a different sign-in origin.
      detached(
        queryClient.resetQueries({ queryKey: organizationListKey(userId) }),
        "session-cache.organization-list",
      );
    }
    sessionId = nextSessionId;
    observeAuthQueryOwner(queryClient);
    detached(observeAuthTransition(queryClient), "session-cache.transition");
    if (userId === undefined) {
      return;
    }
    if (cachedFor !== undefined && cachedFor !== userId) {
      userChanged.add(queryClient);
    }
    cachedFor = userId;
    if (
      !isAuthFlowPage() &&
      (userChanged.has(queryClient) || isDocumentEnding())
    ) {
      reloadDocument(nextDocumentFor(queryClient));
    }
  });
};

/**
 * The next page for a different member loads as a new document, so nothing kept
 * in memory for the previous one (router, stores, providers) carries over. In
 * a document nobody claimed, sign-in and onboarding steps stay in the page.
 * Whoever stays, when the browser asks about unsaved work, keeps their page;
 * once another person is signed in, nothing asks.
 */
export const requireFreshDocument = async ({
  queryClient,
  location,
}: {
  queryClient: QueryClient;
  location: { pathname: string; publicHref: string };
}) => {
  const reloadDocumentAt = documentLoaders.get(queryClient);
  if (
    reloadDocumentAt === undefined ||
    !(
      isNewDocumentAt(location.pathname) ||
      (userChanged.has(queryClient) && !isAuthFlowPathname(location.pathname))
    )
  ) {
    shownPages.set(queryClient, location.publicHref);
    return;
  }
  if (keptPages.get(queryClient) === location.publicHref) {
    return;
  }
  const shown = shownPages.get(queryClient);
  // Nothing renders until the next document replaces the page.
  await new Promise<void>((resolve) => {
    reloadDocumentAt(location.publicHref, {
      shown,
      onStay: resolve,
      nextFor: nextDocumentFor(queryClient),
    });
  });
  // The person stays: the page they kept is the only one left in this document.
  if (shown !== undefined) {
    keptPages.set(queryClient, shown);
    redirect({ href: shown, replace: true, throw: true });
  }
};
