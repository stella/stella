import { useState } from "react";
import type { ReactElement } from "react";

import { useHotkey } from "@tanstack/react-hotkeys";
import {
  Link,
  Outlet,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Avatar, AvatarFallback } from "@stll/ui/avatar";
import { CircleUserRoundIcon } from "@stll/ui/icons";
import { matterChromeStyle } from "@stll/ui/matter-colors";
import { SidebarIdentityButton } from "@stll/ui/sidebar";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { WorkspaceShell } from "@stll/ui/workspace-shell";

import { AppHotkeysProvider } from "@/components/app-hotkeys-provider";
import { AppSidebarHeader } from "@/components/app-sidebar-header";
import {
  appSidebarSurfaceProps,
  UNTINTED_APP_SIDEBAR_SURFACE,
} from "@/components/app-sidebar-surface";
import { resolveFeedbackChannel } from "@/components/feedback-dialog.logic";
import { useSidebarFeedback } from "@/components/feedback-sidebar-item";
import {
  controlledDialog,
  frameDialog,
  FrameNoticeTarget,
} from "@/components/frame-dialog";
import { framePart } from "@/components/frame-part";
import { MemberSidebarLoading } from "@/components/member-sidebar-loading";
import { FrameHasMainContext } from "@/components/page-main";
import { pendingDeletion, pendingMatter } from "@/components/pending-dialogs";
import {
  PUBLIC_RAIL_STATUS,
  PublicInspectorRail,
} from "@/components/public-inspector-rail";
import { PublicMemberDock } from "@/components/public-member-dock";
import { PublicSignInRequestContext } from "@/components/public-sign-in-request";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarToggleHotkey,
  useSidebarDialogFocus,
  useSidebarLayout,
} from "@/components/sidebar";
import Tooltip from "@/components/tooltip";
import {
  getWorkspacePrimaryNavItems,
  primaryNavLayout,
  SIDEBAR_GROUPS_CLASS,
} from "@/components/workspace-primary-nav";
import { PageNoticeSlot } from "@/features/session/page-notice-slot";
import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import { useFormatHotkey } from "@/hooks/use-hydration-safe-hotkey-platform";
import { usePublicShellInboxEntryEnabled } from "@/hooks/use-inbox-preview";
import {
  type PublicAudience,
  usePublicAudience,
} from "@/hooks/use-public-audience";
import { getAnalytics } from "@/lib/analytics/provider";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import { HOTKEYS } from "@/lib/hotkeys";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { isPublicLawEnabled } from "@/lib/public-law-launch";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { useEntityDeletionStore } from "@/lib/workspaces/entity-deletion-store";

const SignInDialog = frameDialog(async () => {
  const module = await import("@/components/auth/sign-in-dialog");
  return { default: module.SignInDialog };
}, controlledDialog("settings.menu.signIn"));

const AppSidebar = framePart(
  async () => {
    const module = await import("@/components/app-sidebar");
    return { default: module.AppSidebar };
  },
  { wrap: (notice) => <MemberSidebarLoading notice={notice} /> },
  () => <MemberSidebarLoading />,
);

const CreateMatterDialog = frameDialog(async () => {
  const module = await import("@/components/workspaces/create-matter-dialog");
  return { default: module.CreateMatterDialog };
}, pendingMatter);

const EntityDeletionDialog = frameDialog(async () => {
  const module = await import("@/components/workspaces/entity-deletion-dialog");
  return { default: module.EntityDeletionDialog };
}, pendingDeletion);

const SearchDialog = frameDialog(async () => {
  const module = await import("@/components/search-dialog");
  return { default: module.SearchDialog };
}, controlledDialog("workspaces.partSearch"));

// Loaded lazily so its authed deps (the browser auth client via
// use-sign-out, and the organization query module) never enter the
// SSR-reachable graph of this public shell. It only renders client-side
// once auth resolves to authenticated.
const SidebarUserMenu = framePart(async () => {
  const module = await import("@/components/sidebar-user-menu");
  return { default: module.SidebarUserMenu };
}, "quiet");

type PublicWorkspaceShellProps = {
  /**
   * What the chrome frames: the routed page, unless the caller is standing in
   * for one that is still loading. The chrome itself is the same either way,
   * which is the point — a load below it must not take the shell with it.
   */
  content?: ReactElement | undefined;
  /**
   * The surface's own inspector dock. It replaces the default (a member's
   * inspector, the anonymous rail for anyone else), so a surface that supplies
   * one owns the whole right column, sign-in affordances included.
   */
  inspector?: ReactElement | undefined;
  topBar: ReactElement;
};

/**
 * Shared chrome for the public, selectively-SSR'd surfaces (`/law`,
 * `/knowledge`). Owns the sidebar, the anonymous inspector rail, the
 * sign-in round-trip, and the authenticated-user context; each surface
 * supplies its own breadcrumb `topBar`.
 */
export const PublicWorkspaceShell = ({
  content,
  inspector,
  topBar,
}: PublicWorkspaceShellProps) => {
  const t = useTranslations();
  const authStatus = useClientAuthStatus();
  const audience = usePublicAudience();
  const createMatterDialogMounted = useCreateMatterStore(
    (state) => state.dialog.status !== "closed",
  );
  const deletionAsked = useEntityDeletionStore(
    (state) => state.requests.at(0)?.id,
  );
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [authRedirectTo, setAuthRedirectTo] = useState<string | null>(null);
  const requestAuth = (redirectTo: string) => {
    setAuthRedirectTo(redirectTo);
  };
  // Always mounted, for every audience: the session answers while the page is
  // on screen, and a provider added then would replace all of it.
  return (
    <AuthenticatedUserProvider
      user={audience.type === "member" ? audience.user : null}
    >
      <AppHotkeysProvider>
        <div className="contents" style={matterChromeStyle(null)}>
          <PublicSignInRequestContext value={requestAuth}>
            <FrameNoticeTarget value={target}>
              <SidebarProvider>
                <SidebarToggleHotkey />
                <WorkspaceShell
                  endDock={
                    inspector ?? (
                      <DefaultInspector
                        audience={audience}
                        authStatus={authStatus}
                        requestAuth={requestAuth}
                      />
                    )
                  }
                  navigation={{
                    content: (
                      <PublicShellSidebar
                        audience={audience}
                        authStatus={authStatus}
                        requestAuth={requestAuth}
                      />
                    ),
                    mode: "responsive",
                  }}
                  skipToContentLabel={t("common.skipToContent")}
                  topBar={() => (
                    <>
                      {topBar}
                      <PageNoticeSlot />
                      <div ref={setTarget} />
                    </>
                  )}
                >
                  <FrameHasMainContext value>
                    {content ?? <Outlet />}
                  </FrameHasMainContext>
                </WorkspaceShell>
                {authRedirectTo !== null && (
                  <SignInDialog
                    onOpenChange={(open) => {
                      if (!open) {
                        setAuthRedirectTo(null);
                      }
                    }}
                    open
                    redirectTo={authRedirectTo}
                  />
                )}
                {audience.type === "member" && deletionAsked !== undefined && (
                  <EntityDeletionDialog />
                )}
                {authStatus.isAuthenticated && createMatterDialogMounted && (
                  <CreateMatterDialog />
                )}
              </SidebarProvider>
            </FrameNoticeTarget>
          </PublicSignInRequestContext>
        </div>
      </AppHotkeysProvider>
    </AuthenticatedUserProvider>
  );
};

type PublicShellPanelProps = {
  audience: PublicAudience;
  authStatus: ReturnType<typeof useClientAuthStatus>;
  requestAuth: (redirectTo: string) => void;
};

/** The inspector of a surface that brings none of its own. */
const DefaultInspector = ({
  audience,
  authStatus,
  requestAuth,
}: PublicShellPanelProps) => {
  if (audience.type === "member") {
    return <PublicMemberDock user={audience.user} />;
  }
  if (authStatus.status === "checking") {
    return <PublicInspectorRail status={PUBLIC_RAIL_STATUS.pending} />;
  }
  return (
    <PublicInspectorRail
      onActivate={() => requestAuth("/chat/new")}
      status={PUBLIC_RAIL_STATUS.ready}
    />
  );
};

const PublicShellSidebar = ({
  audience,
  authStatus,
  requestAuth,
}: PublicShellPanelProps) => {
  switch (audience.type) {
    case "visitor":
      return (
        <PublicSidebar authStatus={authStatus} requestAuth={requestAuth} />
      );
    // Outside the boundary below: one that suspends after showing this would
    // keep it in the page, hidden, beside its fallback.
    case "member-loading":
      return <MemberSidebarLoading />;
    case "member":
      return <AppSidebar surface={UNTINTED_APP_SIDEBAR_SURFACE} />;
    default:
      audience satisfies never;
      return panic("Unhandled public audience");
  }
};

const PublicSidebar = ({
  authStatus,
  requestAuth,
}: {
  authStatus: ReturnType<typeof useClientAuthStatus>;
  requestAuth: (redirectTo: string) => void;
}) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const currentHref = useRouterState({
    select: (state) => state.location.href,
  });
  const sidebarLayout = useSidebarLayout();
  const isCollapsed = sidebarLayout === "rail";
  const feedback = useSidebarFeedback(
    resolveFeedbackChannel(authStatus.status),
  );
  const formatHotkey = useFormatHotkey();
  const searchHotkeyLabel = formatHotkey(HOTKEYS.SEARCH);
  const {
    trigger: searchTrigger,
    finalFocus: searchFinalFocus,
    popupRef: searchPopup,
    rememberItem: searchRememberItem,
    rememberShortcut: searchRememberShortcut,
  } = useSidebarDialogFocus();
  const [searchOpen, setSearchOpen] = useState(false);
  // The Inbox has no isomorphic gate of its own (a beta host must not show
  // it to every visitor), so this defers the browser toggle past mount
  // rather than reading localStorage during the hydrating render.
  const inboxEntryEnabled = usePublicShellInboxEntryEnabled();
  // This shell is server-rendered; the localStorage-backed preview
  // toggle is browser-only and would mismatch hydration. The host/env
  // gate is isomorphic, and anyone rendering this shell passed it.
  const primaryNavItems = getWorkspacePrimaryNavItems({
    includeInbox: inboxEntryEnabled,
    includePublicLaw: isPublicLawEnabled(),
    includeTimesheets: false,
    publicKnowledge: isPublicKnowledgeEnabled(),
  });

  const requestPrivateFeature = (redirectTo: string) => {
    if (authStatus.isAuthenticated) {
      return;
    }

    if (authStatus.status === "checking") {
      return;
    }

    requestAuth(redirectTo);
  };

  const openSearch = () => {
    if (authStatus.isAuthenticated) {
      setSearchOpen(true);
      return;
    }

    requestPrivateFeature(currentHref);
  };

  useHotkey(HOTKEYS.SEARCH, (event) => {
    if (authStatus.isAuthenticated && !searchOpen) {
      searchRememberShortcut(event);
    }
    openSearch();
  });

  const navigation = (
    <Sidebar
      dialogOpen={feedback.open || searchOpen}
      {...appSidebarSurfaceProps(UNTINTED_APP_SIDEBAR_SURFACE)}
      aria-label={t("navigation.toggleSidebar")}
      collapsible="icon"
    >
      <AppSidebarHeader />
      <SidebarContent>
        <SidebarGroup className={SIDEBAR_GROUPS_CLASS}>
          {primaryNavLayout(primaryNavItems).groups.map(({ id, rows }) => (
            <SidebarMenu key={id}>
              {rows.map((item) => {
                const Icon = item.icon;
                const label = t(item.labelKey);

                if (item.kind === "action") {
                  return (
                    <SidebarMenuItem key={item.id}>
                      <SidebarMenuButton
                        aria-label={label}
                        disabled={authStatus.status === "checking"}
                        ref={searchTrigger}
                        onClick={containedEventHandler(() => {
                          if (authStatus.isAuthenticated) {
                            searchRememberItem();
                          }
                          openSearch();
                        })}
                        tooltip={label}
                      >
                        <Icon />
                        <span>{label}</span>
                      </SidebarMenuButton>
                      <SidebarMenuBadge>
                        <kbd className="text-muted-foreground text-3xs">
                          {searchHotkeyLabel}
                        </kbd>
                      </SidebarMenuBadge>
                    </SidebarMenuItem>
                  );
                }

                if (item.audience === "public") {
                  return (
                    <SidebarMenuItem key={item.id}>
                      <SidebarMenuButton asChild tooltip={label}>
                        <Link
                          activeProps={{ "data-active": true }}
                          aria-label={label}
                          to={item.to}
                        >
                          <Icon />
                          <span>{label}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                }

                return (
                  <SidebarMenuItem key={item.id}>
                    <SidebarMenuButton
                      aria-label={label}
                      disabled={authStatus.status === "checking"}
                      onClick={() => {
                        if (authStatus.isAuthenticated) {
                          navigate({ to: item.to }).catch((error: unknown) => {
                            getAnalytics().captureError(error, {
                              fingerprintKey: "PublicSidebar:failure",
                              scope: {
                                type: "handler",
                                handlerId: "PublicSidebar:failure",
                              },
                            });
                          });
                          return;
                        }
                        requestPrivateFeature(item.to);
                      }}
                      tooltip={label}
                      variant={item.id === "chat" ? "outline" : "default"}
                    >
                      <Icon />
                      <span>{label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          ))}
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {feedback.item}
          {/* Signing in is also how an unreadable session recovers. */}
          {(authStatus.status === "anonymous" ||
            authStatus.status === "unavailable") && (
            <SidebarMenuItem>
              <Tooltip
                content={isCollapsed ? t("session.signIn") : null}
                render={
                  <SidebarIdentityButton
                    aria-label={t("session.signIn")}
                    onClick={() => requestAuth(currentHref)}
                  />
                }
                side="right"
              >
                <Avatar className="size-7 rounded-full">
                  <AvatarFallback>
                    <CircleUserRoundIcon className="size-4" />
                  </AvatarFallback>
                </Avatar>
                {!isCollapsed && <span>{t("session.signIn")}</span>}
              </Tooltip>
            </SidebarMenuItem>
          )}
          {authStatus.isAuthenticated && (
            <SidebarUserMenu user={authStatus.user} />
          )}
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
  return (
    <>
      {navigation}
      {feedback.dialog}
      {authStatus.isAuthenticated && (
        <SearchDialog
          finalFocus={searchFinalFocus}
          popupRef={searchPopup}
          initialQuery=""
          onOpenChange={setSearchOpen}
          open={searchOpen}
        />
      )}
    </>
  );
};
