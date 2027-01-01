import { lazy, Suspense, useState } from "react";
import type { ComponentType, ReactElement } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { CatchBoundary, useRouterState } from "@tanstack/react-router";
import { panic } from "better-result";

import { useLayoutSyncEffect, useMountEffect } from "@stll/ui/effects";

import { ProtectedPendingInspectorScopeContext } from "@/components/inspector/protected-pending-inspector-scope";
import { useLeafRouteInspectorEntry } from "@/components/inspector/route-inspector-entry";
import {
  FrameHasMainContext,
  PageMain,
  ShellNoticeContext,
} from "@/components/page-main";
import { StellaWordmark } from "@/components/stella-wordmark";
import { PageNoticeSlot } from "@/features/session/page-notice-slot";
import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import type { ClientAuthStatus } from "@/hooks/use-client-auth-status";
import { useRouteGuardsFollowSession } from "@/hooks/use-invalidate-session";
import { useObservedSessionQueryOwner } from "@/lib/account/use-observed-session-query-owner";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { resetAuthTransition, showMemberPage } from "@/lib/session-cache-guard";
import {
  APP_FRAME_SCOPE,
  matchedAppFrameScope,
} from "@/routes/-app-frame-scope";
import type { AppFrameScope } from "@/routes/-app-frame-scope";
import {
  failedBeforeMember,
  frameVisitor,
  resolveLiveMemberUser,
  selectAppFrame,
  visitorChanged,
} from "@/routes/-app-frame.logic";
import type { AppFrame, AppFrameAudience } from "@/routes/-app-frame.logic";
import { AuthFrameNote } from "@/routes/-auth-frame-note";
import {
  AuthFrameShell,
  AuthPickersPending,
} from "@/routes/-auth-frame.pending";
import { LazyKnowledgePublicFrame } from "@/routes/-knowledge-public-frame.lazy";
import { ProtectedPendingSkeleton } from "@/routes/-protected-pending-skeleton";
import {
  useLeafPendingView,
  useLeafRedirectFrameScope,
} from "@/routes/-route-pending-view";

// The signed-in frame (sidebar, inspector, chat and their registrations) loads
// only once a member is known, so sign-in and pages for visitors never
// evaluate it.
const LazyProtectedAppFrame = lazy(async () => {
  const module = await import("@/routes/-protected-app");
  return { default: module.ProtectedAppFrame };
});

const AuthFramePickers = lazy(async () => ({
  default: (await import("@/routes/-auth-frame-pickers")).AuthFramePickers,
}));

const isAuthenticatedUser = (value: unknown): value is AuthenticatedUser =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  "activeOrganizationId" in value &&
  typeof value.activeOrganizationId === "string";

const audienceOf = (authStatus: ClientAuthStatus): AppFrameAudience =>
  authStatus.status === "authenticated" ? "member" : authStatus.status;

type MatchWithContext = { context?: unknown };

/** The signed-in user a matched route's guard put in its context, if any. */
const matchUserOf = ({
  context,
}: MatchWithContext): AuthenticatedUser | undefined => {
  const user: unknown =
    typeof context === "object" && context !== null && "user" in context
      ? context.user
      : undefined;
  return isAuthenticatedUser(user) ? user : undefined;
};

const routeUserOf = (
  matches: readonly MatchWithContext[],
): AuthenticatedUser | undefined => {
  for (const match of matches.toReversed()) {
    const user = matchUserOf(match);
    if (user !== undefined) {
      return user;
    }
  }
  return undefined;
};

const hasMatchUser = (match: MatchWithContext) =>
  matchUserOf(match) !== undefined;

/** Whether what each frame draws around the routes has the main landmark. */
const FRAME_HAS_MAIN = {
  auth: true,
  checking: true,
  member: true,
  neutral: true,
  none: false,
  public: true,
  published: true,
  shell: false,
  unresolved: true,
} as const satisfies Record<AppFrame, boolean>;

/**
 * Who draws the page's notice. A workspace frame does, under its top bar: its
 * sidebar and side panel are fixed to the window and would cover a line above
 * it. A `shell` is such a frame too, drawn by its own layout. Anywhere else
 * the notice stands above the page.
 */
const NOTICE_DRAWN_BY = {
  auth: "frame",
  checking: "host",
  member: "frame",
  neutral: "host",
  none: "host",
  public: "frame",
  published: "frame",
  shell: "frame",
  unresolved: "host",
} as const satisfies Record<AppFrame, "frame" | "host">;

/**
 * Renders the frame the matched routes call for around them. The frame lives
 * here, above the routes, so moving between signed-in pages keeps it mounted:
 * every member frame renders at this one position, keyed by organization and
 * user, so a page change never remounts it and an organization switch always
 * does.
 */
type AppFrameHostProps = {
  children: ReactElement;
  frames?: {
    member: ComponentType<{ children: ReactElement; user: AuthenticatedUser }>;
    public: ComponentType<{ children: ReactElement }>;
  };
};

const mountDeferredBrowserExtensionBridge = () => {
  const controller = new AbortController();
  let unmount: (() => void) | undefined;
  detached(
    (async () => {
      const { mountBrowserExtensionBridge } =
        await import("@/features/chat/browser-control/browser-extension-bridge");
      if (controller.signal.aborted) {
        return;
      }
      unmount = mountBrowserExtensionBridge();
    })(),
    "app-frame-host.mount-browser-extension-bridge",
  );
  return () => {
    controller.abort();
    unmount?.();
  };
};

type OpenedBeforeSessionInput = {
  audience: AppFrameAudience | undefined;
  /** Whether a frame was already shown to someone in this tab. */
  hasShownVisitor: boolean;
  scope: AppFrameScope;
};

/**
 * Whether the published page on screen was opened before its visitor was
 * known. Until they leave it, a member keeps the frame it opened in: their own
 * would mount the page again, and what was typed or opened on it would go.
 * Whoever signs in on the page is a new visitor: their page mounts anew
 * whatever its frame, so it is in their own.
 */
const useOpenedBeforeSession = ({
  audience,
  hasShownVisitor,
  scope,
}: OpenedBeforeSessionInput): boolean => {
  const pagePath = useRouterState({
    select: (state) => state.matches.at(-1)?.pathname ?? null,
  });
  const [openedPath, setOpenedPath] = useState<string | null>(null);
  const opensNow =
    scope === APP_FRAME_SCOPE.published &&
    audience === "checking" &&
    !hasShownVisitor;
  const staysOpen =
    openedPath === pagePath &&
    (audience === "checking" || audience === "member");
  const nextOpenedPath = opensNow || staysOpen ? pagePath : null;
  if (openedPath !== nextOpenedPath) {
    setOpenedPath(nextOpenedPath);
  }
  return nextOpenedPath !== null;
};

export const AppFrameHost = ({ children, frames }: AppFrameHostProps) => {
  // The one owner of the browser extension bridge: it sits above every frame,
  // including routes with no frame, so each chat send path sees the pairing.
  // Loaded after mount so browser-control code stays out of the startup chunk.
  useMountEffect(mountDeferredBrowserExtensionBridge);
  const MemberFrame = frames?.member ?? LazyProtectedAppFrame;
  const PublicFrame = frames?.public ?? LazyKnowledgePublicFrame;
  const scope = useRouterState({
    select: (state) => matchedAppFrameScope(state.matches),
  });
  const leafPendingView = useLeafPendingView();
  const inspectorOnEntry = useLeafRouteInspectorEntry();
  const redirectScope = useLeafRedirectFrameScope();
  const routeUser = useRouterState({
    select: (state) => routeUserOf(state.matches),
  });
  const guardFailed = useRouterState({
    select: (state) => failedBeforeMember(state.matches, hasMatchUser),
  });
  const publicKnowledge = isPublicKnowledgeEnabled();
  const needsAudience =
    selectAppFrame({
      scope,
      hasRouteUser: routeUser !== undefined,
      publicKnowledge,
      redirectScope,
    }) === "unresolved";
  // Asked for only where the frame depends on it: other pages keep exactly
  // the requests they make today.
  const authStatus = useClientAuthStatus({ enabled: needsAudience });
  const audience = needsAudience ? audienceOf(authStatus) : undefined;
  const [shownVisitor, setShownVisitor] = useState<string | null>(null);
  const openedBeforeSession = useOpenedBeforeSession({
    audience,
    hasShownVisitor: shownVisitor !== null,
    scope,
  });
  const frame = selectAppFrame({
    scope,
    hasRouteUser: routeUser !== undefined,
    publicKnowledge,
    audience,
    openedBeforeSession,
    redirectScope,
  });
  const routeMemberUser =
    routeUser ??
    (audience === "member" && authStatus.status === "authenticated"
      ? authStatus.user
      : undefined);
  // Told of a session in the same step that empties the cache behind the
  // frame: a query's own observers hear of it a task later, and whatever
  // renders in the frame before that reads its data again.
  const queryClient = useQueryClient();
  const sessionOwner = useObservedSessionQueryOwner(queryClient);
  const memberUser = resolveLiveMemberUser(routeMemberUser, sessionOwner);
  useRouteGuardsFollowSession({
    routesAreBehind: routeMemberUser !== undefined && memberUser === undefined,
    sessionOwner,
  });
  // Where the routes name the member, their page outlives the session it was
  // opened with, and so does what it reads.
  const pageMember =
    frame === "member" && !needsAudience ? memberUser : undefined;
  const pageUserId = pageMember?.id;
  const pageOrganizationId = pageMember?.activeOrganizationId;
  useLayoutSyncEffect(
    () =>
      pageUserId === undefined || pageOrganizationId === undefined
        ? undefined
        : showMemberPage(queryClient, {
            userId: pageUserId,
            organizationId: pageOrganizationId,
          }),
    [queryClient, pageUserId, pageOrganizationId],
  );

  // When the page moves on to another visitor (sign-out, another
  // organization, an expired session), nothing read for the previous one may
  // render again: neither frame shows until the cache holds only what says who
  // is visiting, reads in flight included. The next frame then mounts clean.
  const visitor = frameVisitor(
    frame,
    memberUser === undefined
      ? undefined
      : {
          userId: memberUser.id,
          organizationId: memberUser.activeOrganizationId,
        },
  );
  const initialVisitor = publicKnowledge ? visitor : null;
  const [prevInitialVisitor, setPrevInitialVisitor] = useState<string | null>(
    null,
  );
  const resetting = visitorChanged({ publicKnowledge, shownVisitor, visitor });
  // The first visitor the frame is shown to is recorded as it renders.
  if (prevInitialVisitor !== initialVisitor) {
    setPrevInitialVisitor(initialVisitor);
    if (shownVisitor === null && initialVisitor !== null) {
      setShownVisitor(initialVisitor);
    }
  }
  useLayoutSyncEffect(() => {
    if (!publicKnowledge || visitor === null) {
      return undefined;
    }
    const superseded = new AbortController();
    detached(
      (async () => {
        await resetAuthTransition(queryClient, visitor);
        if (!superseded.signal.aborted) {
          setShownVisitor(visitor);
        }
      })(),
      "app-frame.reset-visitor",
    );
    return () => {
      superseded.abort();
    };
  }, [queryClient, publicKnowledge, visitor]);

  const page = (
    <FrameHasMainContext.Provider value={FRAME_HAS_MAIN[frame]}>
      {NOTICE_DRAWN_BY[frame] === "host" && <PageNoticeSlot />}
      <ShellNoticeContext value={<PageNoticeSlot />}>
        {children}
      </ShellNoticeContext>
    </FrameHasMainContext.Provider>
  );

  // Until the frame mounts, the skeleton already has the page's shape.
  const pending = (
    <ProtectedPendingSkeleton
      body={leafPendingView}
      inspectorOnEntry={inspectorOnEntry}
    />
  );

  // A guard that failed says so in the page, with the retry that runs it
  // again; the skeleton is for a member who is still being looked up.
  const pendingOrFailure =
    guardFailed && !needsAudience ? <PageMain>{page}</PageMain> : pending;

  if (resetting) {
    return pending;
  }

  switch (frame) {
    case "member":
      return memberUser === undefined ? (
        pendingOrFailure
      ) : (
        <ProtectedPendingInspectorScopeContext.Provider
          value={{
            userId: memberUser.id,
            organizationId: memberUser.activeOrganizationId,
          }}
        >
          <Suspense fallback={pending}>
            <MemberFrame
              key={`${memberUser.activeOrganizationId}:${memberUser.id}`}
              user={memberUser}
            >
              {page}
            </MemberFrame>
          </Suspense>
        </ProtectedPendingInspectorScopeContext.Provider>
      );
    // One position for both, so the session's answer keeps the page mounted.
    case "public":
    case "published":
      return (
        <Suspense fallback={pending}>
          <PublicFrame>{page}</PublicFrame>
        </Suspense>
      );
    case "checking":
      return pendingOrFailure;
    case "unresolved":
      // Until the visitor is known, neither frame (nor anything it would
      // fetch) mounts.
      return pending;
    case "neutral":
      // A redirect draws its target's pending view inside the skeleton.
      return <ProtectedPendingSkeleton content={page} />;
    case "auth":
      return (
        <AuthFrameShell
          note={<AuthFrameNote />}
          notice={<PageNoticeSlot />}
          pickers={
            <CatchBoundary getResetKey={() => 0} errorComponent={() => null}>
              <Suspense fallback={<AuthPickersPending />}>
                <AuthFramePickers />
              </Suspense>
            </CatchBoundary>
          }
          wordmark={StellaWordmark}
        >
          {page}
        </AuthFrameShell>
      );
    case "none":
    case "shell":
      return page;
    default: {
      frame satisfies never;
      return panic(`Unhandled frame: ${String(frame)}`);
    }
  }
};
