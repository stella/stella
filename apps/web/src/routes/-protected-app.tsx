import { useCallback, useState } from "react";
import type { ReactNode } from "react";

import { useHotkey } from "@tanstack/react-hotkeys";
import { useMatch, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  ContextMenuSurface,
  type ContextMenuSurfaceOpenEvent,
} from "@stll/ui/entity-actions";
import { PanelRightIcon } from "@stll/ui/icons";
import {
  InspectorDock,
  resolveInspectorDockWidth,
  SIDE_RAIL_ICON_BUTTON_SIZE,
} from "@stll/ui/inspector";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/layout-tokens";
import { matterChromeStyle, resolveMatterColor } from "@stll/ui/matter-colors";
import type { MatterChromeStyle } from "@stll/ui/matter-colors";
import { Menu, MenuAnchor, MenuPopup } from "@stll/ui/menu";
import { Separator } from "@stll/ui/separator";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "@stll/ui/sheet";
import { TOAST_RIGHT_OFFSET_VAR } from "@stll/ui/toast";
import { useViewportWidth } from "@stll/ui/use-viewport-width";
import { cn } from "@stll/ui/utils";
import { WorkspaceEndRail } from "@stll/ui/workspace-shell";
import { WorkspaceFrame } from "@stll/workspace-ui/workspace-frame";

import { ApiVersionMismatchReporter } from "@/components/api-version-mismatch-refresh";
import { AppHotkeysProvider } from "@/components/app-hotkeys-provider";
import { AppSidebar } from "@/components/app-sidebar";
import { appSidebarSurfaceOf } from "@/components/app-sidebar-surface";
import { FrameNoticeTarget } from "@/components/frame-dialog";
import { FramePart, framePart } from "@/components/frame-part";
import { WordDownloadHost } from "@/components/inspector/word-download-host";
import "@/components/inspector/workspace-inspector-views";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { createObservedSystem, useObservedValue } from "@stll/ui/effects-dom";
import type { ObservedSystem } from "@stll/ui/effects-dom";

import { AppBreadcrumbs } from "@/components/breadcrumbs/app-breadcrumbs";
import { ChatEditorProvider } from "@/components/chat-editor-provider";
import { ChatMentionProviders } from "@/components/chat-mention-providers";
import { DocxEditorHost } from "@/components/docx/docx-editor-host";
import { DragAndDropLiveRegion } from "@/components/drag-and-drop-live-region";
import { resolveInspectorDockVisibility } from "@/components/inspector/inspector-dock-visibility";
import { InspectorLoadFailure } from "@/components/inspector/inspector-load-failure";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { toggleInspectorPane } from "@/components/inspector/inspector-tab-selection";
import { getInspectorTabWorkspaceId } from "@/components/inspector/inspector-tab-workspace";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type {
  InspectorBroadcastScope,
  InspectorTab,
} from "@/components/inspector/inspector-tabs-store";
import { newChatMatterScope } from "@/components/inspector/new-chat-scope";
import { useSharedInspectorPaneWidth } from "@/components/inspector/pane-width-storage";
import { InspectorPanelPending } from "@/components/inspector/registered-inspector-view";
import {
  DeclineInspectorPaneContext,
  useRouteInspectorReservation,
} from "@/components/inspector/route-inspector-entry";
import { TabDraftLeaveConfirmation } from "@/components/inspector/tab-draft-leave-confirmation";
import { useCloseEndedMatterTabs } from "@/components/inspector/use-close-ended-matter-tabs";
import {
  isInspectorScopeAttached,
  useInspectorScopeAttached,
} from "@/components/inspector/use-inspector-scope-attached";
import { useInspectorTabPersistence } from "@/components/inspector/use-inspector-tab-persistence";
import { useRouteWorkspaceId } from "@/components/inspector/use-route-workspace-id";
import { KeyboardShortcutsDialog } from "@/components/keyboard-shortcuts-dialog";
import { NotificationBell } from "@/components/notification-bell";
import { QuickEntry } from "@/components/quick-entry";
import {
  AIAvailabilityProvider,
  useMayChangeAISettings,
} from "@/components/require-ai-key";
import { SelfhostUpdateBanner } from "@/components/selfhost-update-banner";
import { ShortcutEchoHud } from "@/components/shortcut-echo-hud";
import {
  PanelTrigger,
  SidebarProvider,
  SidebarToggleHotkey,
  SidebarTrigger,
  useSidebar,
  useSidebarInlineSize,
} from "@/components/sidebar";
import { AttachedTemplateUploadDialog } from "@/components/workspaces/attached-template-upload-dialog";
import { CreateMatterDialog } from "@/components/workspaces/create-matter-dialog";
import { DocumentReferenceUploadDialog } from "@/components/workspaces/document-reference-upload-dialog";
import { EntityDeletionDialog } from "@/components/workspaces/entity-deletion-dialog";
import { useGlobalChatMentionRegistration } from "@/features/chat/hooks/use-global-chat-mention-registration";
import { MakeSkillReviewDialog } from "@/features/chat/make-skill-review-dialog";
import { PlaybookPaneLeaveConfirmation } from "@/features/knowledge/playbook-editor/playbook-pane-leave-confirmation";
import { LawSuggestionRunNotice } from "@/features/law-suggestions/law-suggestion-run-notice";
import { PageNoticeSlot } from "@/features/session/page-notice-slot";
import { GlobalTimer } from "@/features/time-timers/global-timer";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useInboxPreviewEnabled } from "@/hooks/use-inbox-preview";
import { selectLoadedLang, useI18nStore } from "@/i18n/i18n-store";
import { rememberFrameHints } from "@/lib/account/presentation-prefs/frame-hints";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { ChromeHeaderActionsSlot } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { setAISettingsWay } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useEffectiveHotkey } from "@/lib/use-effective-shortcuts";
import { useQueryViewError } from "@/lib/use-query-view";
import { useUserEventRefreshes } from "@/lib/user-events-sse";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import { useForgetEndedMatters } from "@/lib/workspaces/use-matter-access";
import { shouldForceSidebarCollapsed } from "@/routes/-inspector-pane-width";
import {
  chatMenuFailure,
  ChatMenuPending,
} from "@/routes/-protected-app/-components/chat-menu-content";
import { ExactDuplicateUploadDialog } from "@/routes/-protected-app/-components/exact-duplicate-upload-dialog";
import { PaymentRetryBanner } from "@/routes/-protected-app/-components/payment-retry-banner";
import {
  createSessionActivity,
  isSessionActivityCancelled,
  SESSION_ACTIVITY_INTERVAL_MS,
} from "@/routes/-session-activity";
import { UploadUnloadGuard } from "@/routes/-upload-unload-guard";

const loadInspector = async () => ({
  default: (await import("@/components/inspector/inspector-panel"))
    .InspectorPanel,
});
const LazyNewChatMenuItem = framePart(
  async () => {
    const module =
      await import("@/routes/-protected-app/-components/new-chat-menu-item");
    return { default: module.NewChatMenuItem };
  },
  chatMenuFailure,
  ({ label }) => <ChatMenuPending label={label} />,
);

// Visual shell for the inspector rail while the panel chunk is
// loading. Mirrors the real rail's chrome (top toggle, bottom
// "new chat") so the rail doesn't render as an empty strip during
// the lazy chunk fetch. Buttons are inert; they activate once the
// real panel mounts.
const InspectorRailFallback = () => {
  const t = useTranslations();

  return (
    <div className="flex h-full border-s bg-(--matter-background-tint) shadow-lg">
      <WorkspaceEndRail
        chatAction={{
          label: t("chat.newChat"),
          reason: t("common.loading"),
          status: "unavailable",
        }}
        className="h-full bg-(--matter-sidebar-tint)"
        label={t("inspector.title")}
        topAction={
          <span
            aria-hidden="true"
            className={cn(
              "text-muted-foreground flex items-center justify-center",
              SIDE_RAIL_ICON_BUTTON_SIZE,
            )}
          >
            <DirectionalIcon className="size-4" icon={PanelRightIcon} />
          </span>
        }
      />
    </div>
  );
};

/**
 * The signed-in app chrome: sidebar, inspector dock, chat providers and the
 * header. `_protected` renders it around its routes; any other route tree
 * that shows member pages renders it the same way for a signed-in user.
 */
export const ProtectedAppFrame = ({
  user,
  children,
}: {
  user: AuthenticatedUser;
  children: ReactNode;
}) => (
  <AppHotkeysProvider>
    <ProtectedAppFrameInner user={user}>{children}</ProtectedAppFrameInner>
  </AppHotkeysProvider>
);

const ProtectedAppFrameInner = ({
  user,
  children,
}: {
  user: AuthenticatedUser;
  children: ReactNode;
}) => {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const t = useTranslations();
  useMountEffect(() => {
    const activity = createSessionActivity({
      page: document,
      observe: async (signal) => {
        const { authClient } = await import("@/lib/auth-client");
        const result = await authClient.getSession({
          query: { disableCookieCache: true },
          fetchOptions: { signal },
        });
        if (result.error && !isSessionActivityCancelled(result.error, signal)) {
          await Promise.reject(toAuthClientError(result.error));
        }
      },
    });
    const tick = () => detached(activity.tick(), "session.activity");
    const interval = window.setInterval(tick, SESSION_ACTIVITY_INTERVAL_MS);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      activity.dispose();
      window.clearInterval(interval);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  });
  const analyticsUser = user;
  const inspectorBroadcastUserId = user.id;
  const inspectorBroadcastOrganizationId = user.activeOrganizationId;
  useUserEventRefreshes({
    organizationId: user.activeOrganizationId,
    userId: user.id,
  });
  const activeWorkspaceId = useRouteWorkspaceId();
  const workspaceNavigationView = queryView(
    useChromeQuery(
      workspacesNavigationOptions({
        organizationId: inspectorBroadcastOrganizationId,
        userId: inspectorBroadcastUserId,
      }),
    ),
  );
  useQueryViewError(workspaceNavigationView, "ProtectedAppFrame:query");
  const workspaceNavigation =
    workspaceNavigationView.type === "items"
      ? workspaceNavigationView.items
      : undefined;
  const activeWorkspace = workspaceNavigation?.workspaces.find(
    ({ id }) => id === activeWorkspaceId,
  );
  const activeMatterColor = activeWorkspaceId
    ? resolveMatterColor(activeWorkspaceId, activeWorkspace?.color ?? null)
    : null;
  const routeMatterChromeStyle = matterChromeStyle(activeMatterColor);
  // Restore the authenticated tab scope before any previous scope can paint.
  const reserveRestoredPane = useInspectorTabPersistence({
    organizationId: inspectorBroadcastOrganizationId,
    userId: inspectorBroadcastUserId,
  });
  useForgetEndedMatters({
    organizationId: inspectorBroadcastOrganizationId,
    userId: inspectorBroadcastUserId,
  });
  useCloseEndedMatterTabs({
    organizationId: inspectorBroadcastOrganizationId,
    userId: inspectorBroadcastUserId,
  });
  // A page that opens the pane on entry has it reserved until the inspector
  // holds a tab (the page opens its own after mounting); from then on the
  // tabs, and the member minimizing them, decide as anywhere else.
  const inspectorTabsRestored = useInspectorScopeAttached({
    organizationId: inspectorBroadcastOrganizationId,
    userId: inspectorBroadcastUserId,
  });
  const holdsTabs = useInspectorTabsStore((state) => state.tabs.length > 0);
  const hasInspectorTabs = inspectorTabsRestored && holdsTabs;
  const { decline: declineInspectorPane, reserved: reservedForPage } =
    useRouteInspectorReservation({ hasTabs: hasInspectorTabs });
  const reserveInspectorPane = reserveRestoredPane || reservedForPage;
  const inspectorPaneOpen = useInspectorTabsStore(
    (state) => state.tabs.length > 0 && !state.minimized,
  );
  useExternalSyncEffect(() => {
    if (inspectorTabsRestored) {
      rememberFrameHints({ paneOpen: inspectorPaneOpen });
    }
  }, [inspectorPaneOpen, inspectorTabsRestored]);
  const viewportWidth = useViewportWidth();
  const forceSidebarCollapsed = shouldForceSidebarCollapsed({
    inspectorPaneOpen: inspectorPaneOpen || reserveInspectorPane,
    viewportWidth,
  });

  // Mod+J — toggles the inspector pane. With tabs already open it
  // restores or hides the pane regardless of route, so users can
  // minimise inside a matter and reopen from anywhere. With no
  // tabs the action becomes "open a fresh chat", which is only
  // meaningful inside a matter (we need somewhere to scope the
  // chat to); on non-workspace routes it's a no-op.
  const handleToggleInspectorHotkey = useCallback(() => {
    const store = useInspectorTabsStore.getState();
    if (store.tabs.length > 0) {
      toggleInspectorPane();
      return;
    }
    if (activeWorkspaceId) {
      store.openChat({
        ...newChatMatterScope(activeWorkspaceId),
        focus: INSPECTOR_FOCUS_INTENT.claim,
      });
    }
  }, [activeWorkspaceId]);
  useHotkey(useEffectiveHotkey("toggleChat"), handleToggleInspectorHotkey);
  useHotkey(useEffectiveHotkey("newChat"), () => {
    useInspectorTabsStore.getState().openChat({
      ...newChatMatterScope(activeWorkspaceId),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
  });

  return (
    <AuthenticatedUserProvider
      key={`${inspectorBroadcastOrganizationId}:${inspectorBroadcastUserId}`}
      user={analyticsUser}
    >
      <div className="contents" style={routeMatterChromeStyle}>
        <SidebarProvider forceCollapsed={forceSidebarCollapsed}>
          <SidebarToggleHotkey />
          <ChatMentionProviders>
            <AIAvailabilityProvider>
              <ChatEditorProvider>
                <FrameNoticeTarget value={target}>
                  <GlobalChatMentionRegistration />
                  <AISettingsWay />
                  <PlaybookPaneLeaveConfirmation />
                  <TabDraftLeaveConfirmation />
                  <WordDownloadHost
                    key={JSON.stringify([user.id, user.activeOrganizationId])}
                  />
                  <DragAndDropLiveRegion />
                  <WorkspaceFrame
                    composition="host-responsive"
                    endDock={
                      <WorkspaceInspectorSidePanel
                        reservePane={reserveInspectorPane}
                        scope={{
                          organizationId: inspectorBroadcastOrganizationId,
                          userId: inspectorBroadcastUserId,
                        }}
                        routeMatterChromeStyle={routeMatterChromeStyle}
                        routeMatterColor={activeMatterColor}
                      />
                    }
                    navigation={{
                      content: (
                        <AppSidebar
                          surface={appSidebarSurfaceOf(activeMatterColor)}
                        />
                      ),
                      mode: "responsive",
                    }}
                    skipToContentLabel={t("common.skipToContent")}
                    topBar={() => (
                      <>
                        <ProtectedContent />
                        <div ref={setTarget} />
                      </>
                    )}
                  >
                    <DeclineInspectorPaneContext value={declineInspectorPane}>
                      {children}
                    </DeclineInspectorPaneContext>
                  </WorkspaceFrame>
                  {/* Above both the outlet and the inspector: the DOCX editor
                    moves between their two slots instead of being rebuilt
                    when the document and the review trade panes. */}
                  <DocxEditorHost />
                  <QuickEntry />
                  <CreateMatterDialog />
                  <EntityDeletionDialog />
                  <MakeSkillReviewDialog />
                  {/* Not lazy: React holds the inspector's first requests back
                    for 300 ms after another boundary was revealed. */}
                  <LawSuggestionRunNotice />
                  <AttachedTemplateUploadDialog />
                  <DocumentReferenceUploadDialog />
                  <ExactDuplicateUploadDialog />
                  <ShortcutEchoHud />
                  <KeyboardShortcutsDialog />
                </FrameNoticeTarget>
              </ChatEditorProvider>
            </AIAvailabilityProvider>
          </ChatMentionProviders>
        </SidebarProvider>
      </div>
    </AuthenticatedUserProvider>
  );
};

function GlobalChatMentionRegistration() {
  useGlobalChatMentionRegistration();

  return null;
}

/** Gives notices, which show outside this frame, the way to the AI settings. */
function AISettingsWay() {
  const navigate = useNavigate();
  const mayChangeSettings = useMayChangeAISettings();
  useExternalSyncEffect(() => {
    if (!mayChangeSettings) {
      return undefined;
    }
    setAISettingsWay(() =>
      detached(
        navigate({ to: "/settings/organization/ai" }),
        "protected-app.open-ai-settings",
      ),
    );
    return () => setAISettingsWay(null);
  }, [mayChangeSettings, navigate]);

  return null;
}

function ProtectedContent() {
  const t = useTranslations();
  const { isMobile } = useSidebar();
  const projectMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId",
    shouldThrow: false,
  });
  const workspaceId = projectMatch?.params.workspaceId;
  // Not mounting the bell is the whole gate: it is the only consumer of the
  // notifications query and of the user event stream.
  const inboxPreviewEnabled = useInboxPreviewEnabled();

  // Inspector toggle wiring — the right-side `PanelRightIcon`
  // button is the universal entry point for the inspector pane.
  // It's available everywhere (workspace, knowledge, dashboards),
  // not just inside a matter, so users can pop a minimised pane
  // back open from any route. Inside a workspace it doubles as
  // "create new chat" when no tabs are open yet.
  const inspectorMinimized = useInspectorTabsStore((s) => s.minimized);
  const inspectorTabsCount = useInspectorTabsStore((s) => s.tabs.length);
  const openInspectorChat = useInspectorTabsStore((s) => s.openChat);
  const handleInspectorButtonClick = () => {
    if (inspectorTabsCount === 0) {
      // No tabs yet — open a new chat. With a matter context the
      // chat is workspace-scoped and seeded with that matter's
      // contextMatterIds; outside a matter we open a global chat.
      openInspectorChat({
        ...(workspaceId === undefined
          ? {}
          : { workspaceId, contextMatterIds: [workspaceId] }),
        focus: INSPECTOR_FOCUS_INTENT.claim,
      });
      return;
    }
    toggleInspectorPane();
  };
  const inspectorButtonTitle = (() => {
    if (inspectorTabsCount === 0) {
      return t("inspector.openChat");
    }
    if (inspectorMinimized) {
      return t("inspector.showPane");
    }
    return t("inspector.hidePane");
  })();

  // Right-clicking the chrome's icon row (including the empty
  // space after the last icon) offers a quick "Open new chat"
  // shortcut without forcing a trip to the inspector toggle.
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [chatMenuAnchor, setChatMenuAnchor] = useState<{
    getBoundingClientRect: () => DOMRect;
  } | null>(null);
  const [chatMenuOpener, setChatMenuOpener] = useState<HTMLElement | null>(
    null,
  );
  const handleIconRowContextMenu = ({
    anchor,
    returnFocus,
    event,
  }: ContextMenuSurfaceOpenEvent) => {
    setChatMenuOpener(
      returnFocus ??
        (event.currentTarget instanceof HTMLElement
          ? event.currentTarget
          : null),
    );
    setChatMenuAnchor(anchor);
    setChatMenuOpen(true);
  };
  const handleOpenNewChatFromMenu = () => {
    openInspectorChat({
      ...(workspaceId === undefined
        ? {}
        : { workspaceId, contextMatterIds: [workspaceId] }),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    setChatMenuOpen(false);
  };

  const chromeActions = (
    <ContextMenuSurface onOpenContextMenu={handleIconRowContextMenu}>
      <div className="ms-auto flex shrink-0 items-center gap-0.5">
        <GlobalTimer mode={isMobile ? "chip" : "reporting"} />
        {/* Routes publish their actions (a matter's upload and menu, a chat's
            threads and + New chat) here via a portal, so they close the row
            without this shell importing any of their slices. */}
        <ChromeHeaderActionsSlot />
      </div>
    </ContextMenuSurface>
  );

  return (
    <>
      <ApiVersionMismatchReporter />
      <UploadUnloadGuard />
      <header
        className={cn(
          "border-sidebar-border @container/top-bar flex shrink-0 items-center gap-2 overflow-hidden border-b bg-(--matter-sidebar-tint) px-4",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        {isMobile && (
          <>
            <SidebarTrigger className="-ms-1" />
            {inboxPreviewEnabled && <NotificationBell placement="toolbar" />}
            <Separator className="h-4" orientation="vertical" />
          </>
        )}
        <AppBreadcrumbs />
        {chromeActions}
        {/* Mobile has no rails: the inspector toggle closes the row at the
            inline end as the sidebar trigger opens it at the start, and each
            opens its panel as a sheet from its own edge. Desktop keeps the
            inspector rail's own toggle. */}
        {isMobile && (
          <>
            <Separator className="h-4" orientation="vertical" />
            <PanelTrigger
              className="-me-1"
              label={inspectorButtonTitle}
              onClick={handleInspectorButtonClick}
              side="right"
            />
          </>
        )}
        <Menu
          onOpenChange={(nextOpen) => {
            setChatMenuOpen(nextOpen);
            if (!nextOpen) {
              setChatMenuAnchor(null);
            }
          }}
          open={chatMenuOpen}
        >
          <MenuAnchor />
          <MenuPopup
            anchor={chatMenuAnchor ?? undefined}
            finalFocus={() => chatMenuOpener}
          >
            <LazyNewChatMenuItem
              label={t("chat.newChat")}
              onClick={handleOpenNewChatFromMenu}
            />
          </MenuPopup>
        </Menu>
      </header>
      <PageNoticeSlot>
        <PaymentRetryBanner fallback={<SelfhostUpdateBanner />} />
      </PageNoticeSlot>
    </>
  );
}

type InspectorWorkspaceResolutionInput = {
  activeId: string | null;
  routeWorkspaceId: string | undefined;
  tabs: readonly InspectorTab[];
};

const resolveInspectorWorkspaceId = ({
  activeId,
  routeWorkspaceId,
  tabs,
}: InspectorWorkspaceResolutionInput): string | undefined => {
  const activeTab =
    activeId === null ? undefined : tabs.find((tab) => tab.id === activeId);
  const activeWorkspaceId = getInspectorTabWorkspaceId(activeTab);
  if (activeWorkspaceId !== undefined) {
    return activeWorkspaceId;
  }

  if (routeWorkspaceId !== undefined) {
    return routeWorkspaceId;
  }

  for (const tab of tabs) {
    const tabWorkspaceId = getInspectorTabWorkspaceId(tab);
    if (tabWorkspaceId !== undefined) {
      return tabWorkspaceId;
    }
  }

  return undefined;
};

/**
 * Whether the phone's sheet is open because it was at the last page load. It
 * then stands there from the first paint on, so it neither slides in nor takes
 * the focus, which would name its Back button in a tooltip. Once it has been
 * closed, opening it is the reader's own act.
 */
const useSheetCameWithPage = ({
  open,
  scope,
}: {
  open: boolean;
  scope: InspectorBroadcastScope;
}): boolean => {
  const [inspector] = useState(createObservedSystem);
  const sinceRestore = useObservedValue<
    ObservedSystem,
    "waiting" | "open" | "closed"
  >(
    inspector,
    (_inspector, emit) => {
      const look = () => {
        const state = useInspectorTabsStore.getState();
        if (!isInspectorScopeAttached(state, scope)) {
          return;
        }
        if (state.tabs.length === 0 || state.minimized) {
          unsubscribe();
          emit("closed");
          return;
        }
        emit("open");
      };
      const unsubscribe = useInspectorTabsStore.subscribe(look);
      look();
      return unsubscribe;
    },
    [scope.organizationId, scope.userId],
    "waiting",
  );
  return open && sinceRestore === "open";
};

/**
 * Workspace inspector pane — file viewers + chat tabs. Mounted at
 * the protected layout level (next to `TemplateAssistantSidePanel`)
 * so its mount survives matter→matter switches without the
 * resizable group it used to live inside being unmounted by the
 * `$workspaceId` route's re-render. Uses the same fixed/spacer
 * pattern as the legacy right chat so the pane spans the full
 * viewport height and the topbar doesn't need to leave room for
 * inspector chrome.
 */
function WorkspaceInspectorSidePanel({
  reservePane,
  routeMatterChromeStyle,
  routeMatterColor,
  scope,
}: {
  reservePane: boolean;
  routeMatterChromeStyle: MatterChromeStyle;
  routeMatterColor: string | null;
  scope: InspectorBroadcastScope;
}) {
  const t = useTranslations();
  const { isMobile } = useSidebar();
  const projectMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId",
    shouldThrow: false,
  });
  const routeWorkspaceId = projectMatch?.params.workspaceId;
  const tabs = useInspectorTabsStore((s) => s.tabs);
  const openChat = useInspectorTabsStore((s) => s.openChat);
  const activeId = useInspectorTabsStore((s) => s.activeId);
  const minimized = useInspectorTabsStore((s) => s.minimized);
  const setMinimized = useInspectorTabsStore((s) => s.setMinimized);
  // Desktop keeps a rail-mounted inspector shell; mobile uses a
  // sheet and relies on the topbar restore button after Back.
  const { dockOpen: showPaneContent, sheetOpen } =
    resolveInspectorDockVisibility({
      reservePane,
      tabCount: tabs.length,
      minimized,
    });
  const sheetCameWithPage = useSheetCameWithPage({
    open: sheetOpen,
    scope,
  });
  const activeWorkspaceId = resolveInspectorWorkspaceId({
    activeId,
    routeWorkspaceId,
    tabs,
  });
  // The pane's width policy (the dragged width, its clamp against the room
  // left beside the sidebar, pointer and keyboard resizing) is the shared
  // inspector's; this panel only supplies the sidebar's inline size.
  const sidebarWidth = useSidebarInlineSize();
  const viewportWidth = useViewportWidth();
  const { resetWidth, resizeHandleProps, width } = useSharedInspectorPaneWidth({
    sidebarWidth,
    viewportWidth,
  });
  // Re-run the offset effect once the new bundle applies: the loaded language
  // (not the one loading) is what flips document.documentElement.dir, so
  // depending on it reads the correct direction.
  const loadedLang = useI18nStore(selectLoadedLang);

  // Rail is always shown; only when there are real tabs and the
  // user hasn't minimized do we widen to the full pane width.
  const dockWidth = resolveInspectorDockWidth({
    paneWidth: width,
    showPaneContent,
  });
  const reservedInlineEndWidthPx = isMobile ? "0px" : `${dockWidth}px`;

  useExternalSyncEffect(() => {
    // The toast offset is consumed via a logical `end-` utility, so the same
    // value reserves the correct edge in both directions.
    document.documentElement.style.setProperty(
      TOAST_RIGHT_OFFSET_VAR,
      reservedInlineEndWidthPx,
    );
    // Folio's find/replace overlay is `justify-end`, so it packs against the
    // inline-end edge: the right in LTR, the LEFT under RTL. The inspector
    // docks to that same edge, so reserve the offset on whichever physical
    // side both occupy and clear the other. In LTR reserve the right (left
    // keeps its default); in RTL the pane docks left (end-0), so reserve the
    // left and clear the right. The overlay reads --folio-find-replace-left in
    // its width calc too, so setting it also keeps the dialog from overflowing
    // the inspector.
    const isRtl = document.documentElement.dir === "rtl";
    document.documentElement.style.setProperty(
      "--folio-find-replace-right",
      isRtl ? "0px" : reservedInlineEndWidthPx,
    );
    if (isRtl) {
      document.documentElement.style.setProperty(
        "--folio-find-replace-left",
        reservedInlineEndWidthPx,
      );
    } else {
      document.documentElement.style.removeProperty(
        "--folio-find-replace-left",
      );
    }

    return () => {
      document.documentElement.style.removeProperty(TOAST_RIGHT_OFFSET_VAR);
      document.documentElement.style.removeProperty(
        "--folio-find-replace-right",
      );
      document.documentElement.style.removeProperty(
        "--folio-find-replace-left",
      );
    };
  }, [reservedInlineEndWidthPx, loadedLang]);

  if (isMobile) {
    return (
      <Sheet
        onOpenChange={(open) => {
          setMinimized(!open);
        }}
        open={sheetOpen}
      >
        <SheetPopup
          className={cn(
            "h-dvh w-full max-w-none md:hidden",
            sheetCameWithPage && "transition-none",
          )}
          {...(sheetCameWithPage && { initialFocus: false })}
          showCloseButton={false}
          side="inline-end"
          style={routeMatterChromeStyle}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t("inspector.title")}</SheetTitle>
          </SheetHeader>
          <FramePart
            load={loadInspector}
            props={{ routeMatterColor, workspaceId: activeWorkspaceId }}
            place="inline"
            pending={<InspectorPanelPending />}
          />
        </SheetPopup>
      </Sheet>
    );
  }

  // The panel owns its rail (the tab strip lives inside `InspectorPanel`), so
  // the dock gets the whole panel as its content and no `rail` of its own;
  // the collapsed width is the rail's, passed in as the dock's width.
  return (
    <InspectorDock
      resizeHandleLabel={t("inspector.resizePane")}
      resizeHandleProps={resizeHandleProps}
      showPaneContent={showPaneContent}
      width={dockWidth}
      onResetWidth={resetWidth}
    >
      <FramePart
        load={loadInspector}
        props={{ routeMatterColor, workspaceId: activeWorkspaceId }}
        place={{
          wrap: (notice) => (
            <InspectorLoadFailure
              expanded={showPaneContent}
              onToggle={() => {
                if (tabs.length === 0) {
                  openChat({
                    ...newChatMatterScope(routeWorkspaceId),
                    focus: INSPECTOR_FOCUS_INTENT.claim,
                  });
                } else {
                  toggleInspectorPane();
                }
              }}
            >
              {notice}
            </InspectorLoadFailure>
          ),
        }}
        pending={<InspectorRailFallback />}
      />
    </InspectorDock>
  );
}
