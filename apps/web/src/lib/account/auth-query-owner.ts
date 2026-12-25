import { CancelledError, hashKey } from "@tanstack/react-query";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { Result } from "better-result";

import { SESSION_END } from "@/lib/account/session-owner";
import type { AuthQueryOwner } from "@/lib/account/session-owner";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";

/** Stands in for the user id in a per-user query key while nobody is signed in. */
export const SIGNED_OUT_QUERY_OWNER = "visitor";

type AuthQueryBinding = {
  owner: AuthQueryOwner;
  signal: AbortSignal;
};

const owners = new WeakMap<QueryClient, AuthQueryOwner>();
const bindings = new WeakMap<Query, AuthQueryBinding>();
const cacheOwners = new WeakMap<Query, AuthQueryOwner>();
/** The organization each cached read was made in. */
const readOrganizations = new WeakMap<Query, string>();
const trackedClients = new WeakSet<QueryClient>();

const recordReadOrganization = (
  query: Query,
  owner: AuthQueryOwner | undefined,
) => {
  if (
    owner !== undefined &&
    owner.organizationId !== null &&
    !readOrganizations.has(query)
  ) {
    readOrganizations.set(query, owner.organizationId);
  }
};

/**
 * Ties every cached read to the organization that was active when it was
 * made, for as long as it is cached. One made before the session was known
 * belongs to the first organization observed.
 */
const recordReadOrganizations = (
  queryClient: QueryClient,
  owner: AuthQueryOwner,
) => {
  const cache = queryClient.getQueryCache();
  for (const query of cache.getAll()) {
    recordReadOrganization(query, owner);
  }
  if (trackedClients.has(queryClient)) {
    return;
  }
  trackedClients.add(queryClient);
  cache.subscribe((event) => {
    if (event.type === "added") {
      recordReadOrganization(event.query, observeAuthQueryOwner(queryClient));
    }
  });
};

/** The organization a cached read was made in; undefined while unknown. */
export const organizationOfRead = (query: Query): string | undefined =>
  readOrganizations.get(query);

/** Called by the session cache guard on successful session observations.
 * Same-owner refreshes retain their snapshot; leaving and returning does not. */
export const observeAuthQueryOwner = (
  queryClient: QueryClient,
): AuthQueryOwner | undefined => {
  const session = queryClient.getQueryState(sessionOptions.queryKey);
  if (session?.status !== "success") {
    return owners.get(queryClient);
  }
  const userId = session.data?.user.id ?? null;
  const organizationId = session.data?.session.activeOrganizationId ?? null;
  const previous = owners.get(queryClient);
  if (
    previous?.userId === userId &&
    previous.organizationId === organizationId
  ) {
    return previous;
  }
  const owner: AuthQueryOwner =
    userId === null
      ? { userId, organizationId: null, end: SESSION_END.observed }
      : { userId, organizationId };
  owners.set(queryClient, owner);
  recordReadOrganizations(queryClient, owner);
  return owner;
};

/**
 * Nobody owns the client's reads any more, and by choice. It holds through
 * every read that finds nobody, until one finds a member.
 */
export const endAuthQueryOwner = (queryClient: QueryClient) => {
  owners.set(queryClient, {
    userId: null,
    organizationId: null,
    end: SESSION_END.signedOut,
  });
};

/** Capture before starting work. An absent or failed session cannot gain
 * ownership from a later successful read. */
export const captureSessionQueryOwner = (queryClient: QueryClient) => {
  const owner = observeAuthQueryOwner(queryClient);
  return queryClient.getQueryState(sessionOptions.queryKey)?.status ===
    "success" &&
    owner !== undefined &&
    owner.userId !== null
    ? owner
    : undefined;
};

/** Lifecycle identity survives an unconfirmed read, but not an observed owner change. */
export const isObservedSessionQueryOwner = (
  queryClient: QueryClient,
  owner: ReturnType<typeof captureSessionQueryOwner>,
): owner is NonNullable<ReturnType<typeof captureSessionQueryOwner>> =>
  owner !== undefined && observeAuthQueryOwner(queryClient) === owner;

export const isCurrentSessionQueryOwner = (
  queryClient: QueryClient,
  owner: ReturnType<typeof captureSessionQueryOwner>,
): boolean =>
  owner !== undefined && captureSessionQueryOwner(queryClient) === owner;

export const isAuthBootstrapQuery = (query: Query): boolean =>
  query.queryHash === hashKey(rootKeys.role) ||
  query.queryHash === hashKey(rootKeys.activeMember);

/** A bootstrap cache value is reusable only for the owner that requested it. */
export const hasCurrentAuthQueryOwner = (
  queryClient: QueryClient,
  query: Query,
): boolean => {
  const binding = bindings.get(query);
  return (
    (cacheOwners.has(query) &&
      cacheOwners.get(query) === owners.get(queryClient)) ||
    (query.state.data === undefined &&
      binding !== undefined &&
      !binding.signal.aborted &&
      binding.owner === owners.get(queryClient))
  );
};

/** One read's hold on the session it started under. */
export type BoundAuthQueryOwner = {
  assertCurrent: () => Result<void, CancelledError>;
  accept: () => Result<void, CancelledError>;
};

/** Bind before importing the SDK or invoking its request. Completion rejects
 * transports that ignore cancellation and replaced Query objects. */
export const bindAuthQueryOwner = ({
  queryClient,
  queryKey,
  signal,
}: {
  queryClient: QueryClient;
  queryKey: QueryKey;
  signal: AbortSignal;
}): Result<BoundAuthQueryOwner, CancelledError> => {
  const owner = captureSessionQueryOwner(queryClient);
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (owner === undefined) {
    return Result.err(new CancelledError({ revert: false }));
  }
  if (owner.organizationId === null || query === undefined || signal.aborted) {
    return Result.err(new CancelledError({ revert: false }));
  }
  const binding = { owner, signal };
  bindings.set(query, binding);
  const assertCurrent = () => {
    if (
      !isCurrentSessionQueryOwner(queryClient, owner) ||
      signal.aborted ||
      bindings.get(query) !== binding ||
      queryClient.getQueryCache().find({ queryKey, exact: true }) !== query
    ) {
      return Result.err(new CancelledError({ revert: false }));
    }
    return Result.ok(undefined);
  };
  return Result.ok({
    assertCurrent,
    accept: () => {
      const current = assertCurrent();
      if (current.isErr()) {
        return current;
      }
      cacheOwners.set(query, owner);
      return Result.ok(undefined);
    },
  });
};

/** Record ownership of an already-seeded bootstrap query (such as
 *  `rootKeys.role`) when it came from another request that resolved the same
 *  owner's authorization, so the session cache guard retains it only for that
 *  owner. */
export const markAuthBootstrapQueryOwner = ({
  queryClient,
  queryKey,
  owner,
}: {
  queryClient: QueryClient;
  queryKey: QueryKey;
  owner: ReturnType<typeof captureSessionQueryOwner>;
}): boolean => {
  if (
    owner === undefined ||
    !isCurrentSessionQueryOwner(queryClient, owner) ||
    owner.organizationId === null
  ) {
    return false;
  }
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (query === undefined) {
    return false;
  }
  cacheOwners.set(query, owner);
  return true;
};
