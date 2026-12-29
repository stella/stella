import {
  CancelledError,
  type DataTag,
  onlineManager,
  type QueryClient,
} from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { panic, Result } from "better-result";

import { PROFESSIONAL_USE_STATUS } from "@stll/api-contract/professional-use";

import { twoFactorRequirementOptions } from "@/lib/account/two-factor-requirement";
import { getAnalytics } from "@/lib/analytics/provider";
import { professionalUseOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { ensureRouteQueryData } from "@/lib/react-query";
import { interruptedPathOf } from "@/lib/redirect";

export const loadAuthContext = async (queryClient: QueryClient) => {
  // An unauthenticated visitor is not an error here: `getSession` resolves
  // with no session. A rejection means the session could not be read at all;
  // preserve that distinction so route recovery handles an outage instead of
  // redirecting an authenticated user to sign-in.
  const sessionPromise = ensureRouteQueryData(queryClient, sessionOptions);
  const sessionResult = await Result.tryPromise({
    try: async () => await sessionPromise,
    catch: (error) => error,
  });
  if (sessionResult.isErr()) {
    getAnalytics().captureError(sessionResult.error, {
      fingerprintKey: "loadAuthContext:failure",
      scope: { type: "handler", handlerId: "loadAuthContext:failure" },
    });
  }
  // Re-observe the same promise so route recovery receives the original
  // rejection, not a Result unwrap error, without repeating the query.
  const sessionData = await sessionPromise;

  return {
    session: sessionData?.session ?? null,
    user: sessionData?.user ?? null,
  };
};

type AuthContext = Awaited<ReturnType<typeof loadAuthContext>>;

type ProfessionalUseResponse =
  ReturnType<typeof professionalUseOptions>["queryKey"] extends DataTag<
    unknown,
    infer TData,
    unknown
  >
    ? TData
    : never;

type ProfessionalUseGuardArgs = {
  authContext?: AuthContext;
  queryClient: QueryClient;
  location: { hash: string; pathname: string; searchStr: string };
  /**
   * The navigation enters the signed-in frame, whose guard reads the
   * organization's two-factor requirement: start that read beside this one.
   */
  entersSignedInFrame?: boolean;
  /**
   * When the two-factor requirement read already returned the caller's
   * professional-use state from the same member-authorization lookup, pass it
   * here to avoid a redundant `/v1/me/professional-use` round trip.
   */
  professionalUse?: ProfessionalUseResponse | undefined;
};

/**
 * The single interactive-route boundary for professional-use acceptance.
 * Public and protected routes both pass through it, so a signed-in account
 * cannot remain on a page whose member actions the API will refuse.
 */
export const requireProfessionalUseForSignedInRoute = async (
  args: ProfessionalUseGuardArgs,
): Promise<AuthContext> => {
  const { queryClient, location, entersSignedInFrame } = args;
  const initial = args.authContext ?? (await loadAuthContext(queryClient));
  if (
    !entersSignedInFrame ||
    !initial.session ||
    initial.session.activeOrganizationId
  ) {
    return await checkProfessionalUse(args, initial);
  }
  // Picking an organization in another tab cancels the first document's
  // account read. Use the session that cancelled it, once, without reusing
  // the professional-use answer or any route context from the first read.
  const pending = checkProfessionalUse(args, initial);
  const first = await Result.tryPromise({
    try: async () => await pending,
    catch: (error) => error,
  });
  if (Result.isOk(first)) {
    return first.value;
  }
  const fresh = queryClient.getQueryState(sessionOptions.queryKey);
  if (
    !cancelledByTransition(first.error) ||
    !onlineManager.isOnline() ||
    fresh?.status !== "success" ||
    !fresh.data?.session.activeOrganizationId ||
    fresh.data.session.userId !== initial.session.userId
  ) {
    return await pending;
  }
  return await checkProfessionalUse(
    { queryClient, location, entersSignedInFrame },
    fresh.data,
    "after-selection",
  );
};

const cancelledByTransition = (error: unknown) =>
  error instanceof CancelledError && error.silent && error.revert;

const checkProfessionalUse = async (
  {
    queryClient,
    location,
    entersSignedInFrame = false,
    professionalUse: suppliedProfessionalUse,
  }: ProfessionalUseGuardArgs,
  authContext: AuthContext,
  attempt: "initial" | "after-selection" = "initial",
): Promise<AuthContext> => {
  if (!authContext.session || location.pathname === "/auth/professional-use") {
    return authContext;
  }
  const { activeOrganizationId, userId } = authContext.session;
  const cachedProfessionalUse = queryClient.getQueryData(
    professionalUseOptions(userId).queryKey,
  );
  if (cachedProfessionalUse?.status === PROFESSIONAL_USE_STATUS.accepted) {
    return authContext;
  }
  let resolvedProfessionalUse = suppliedProfessionalUse;
  if (
    resolvedProfessionalUse === undefined &&
    entersSignedInFrame &&
    activeOrganizationId
  ) {
    // The two-factor requirement endpoint already resolves member authorization
    // and returns `professionalUse` when membership exists, so entering the
    // signed-in frame satisfies both gates in one request. A missing statement
    // or failed initial read falls back below. A failed retry ends the guard.
    const requirement = ensureRouteQueryData(
      queryClient,
      twoFactorRequirementOptions({
        userId,
        organizationId: activeOrganizationId,
      }),
    );
    if (attempt === "after-selection") {
      resolvedProfessionalUse = (await requirement).professionalUse;
    } else {
      const initial = await Result.tryPromise(async () => await requirement);
      if (Result.isOk(initial)) {
        resolvedProfessionalUse = initial.value.professionalUse;
      }
    }
  }

  if (resolvedProfessionalUse?.status === PROFESSIONAL_USE_STATUS.accepted) {
    queryClient.setQueryData(
      professionalUseOptions(userId).queryKey,
      resolvedProfessionalUse,
    );
  }
  const professionalUse =
    resolvedProfessionalUse ??
    (await ensureRouteQueryData(queryClient, professionalUseOptions(userId)));
  switch (professionalUse.status) {
    case PROFESSIONAL_USE_STATUS.accepted:
      return authContext;
    case PROFESSIONAL_USE_STATUS.required:
      redirect({
        to: "/auth/professional-use",
        // An OAuth step (organization, consent) resumes its authorization
        // once the statement is accepted.
        search: { redirectTo: interruptedPathOf(location) },
        replace: true,
        throw: true,
      });
      return panic(
        "TanStack Router did not throw the professional-use redirect.",
      );
    default:
      professionalUse satisfies never;
      return panic("Unhandled professional-use state");
  }
};

// The root route dispatches from a mounted async effect, outside the router's
// loader error boundary. Keep its explicit signed-out fallback local; every
// route loader uses loadAuthContext and therefore preserves read failures.
export const loadAuthContextForRootRedirect = async (
  queryClient: QueryClient,
) => {
  const result = await Result.tryPromise(
    async () => await loadAuthContext(queryClient),
  );
  return result.unwrapOr({
    session: null,
    user: null,
  });
};
