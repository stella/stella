import type * as React from "react";
import { useRef, useState, useSyncExternalStore } from "react";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { useHotkey } from "@tanstack/react-hotkeys";
import {
  hashKey,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi, Link, useMatch, useRouter } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/react/shallow";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useHasMounted,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { useObservedValue } from "@stll/ui/effects-dom";
import {
  ContextMenuSurface,
  type ContextMenuSurfaceOpenEvent,
  type EntityAction,
  EntityActions,
} from "@stll/ui/entity-actions";
import {
  ChevronRightIcon,
  CircleHelpIcon,
  Clock3Icon,
  EllipsisVerticalIcon,
  FileTextIcon,
  ListChecksIcon,
  MessageSquareIcon,
  NewChatIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  UsersIcon,
} from "@stll/ui/icons";
import { IdentityText } from "@stll/ui/identity-text";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { Kbd } from "@stll/ui/kbd";
import { MatterIcon } from "@stll/ui/matter-icon";
import { Menu, MenuPopup, MenuSeparator, MenuTrigger } from "@stll/ui/menu";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { AppSidebarHeader } from "@/components/app-sidebar-header";
import { appSidebarSurfaceProps } from "@/components/app-sidebar-surface";
import type { AppSidebarSurface } from "@/components/app-sidebar-surface";
import {
  chatActivityByWorkspace,
  getMatterPageLinks,
  MATTER_PAGE_LINK_KINDS,
  matterActivityIsKnownEmpty,
  matterActivityItemVisible,
  type MatterPageLink,
  resolveAutomaticExpandedMatterId,
  resolveEntityActivityDestination,
  resolveMatterNavigationTarget,
  resolveSidebarWorkspaceId,
  selectRecentWorkspaces,
} from "@/components/app-sidebar.logic";
import { openEntityInInspector } from "@/components/chat/entity-open";
import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { controlledDialog, frameDialog } from "@/components/frame-dialog";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { MatterActivityRow } from "@/components/matter-activity-row";
import {
  MatterRunBadge,
  MatterRunMarks,
  useRunCounts,
} from "@/components/matter-run-marks";
import { NotificationBell } from "@/components/notification-bell";
import { PendingApprovalsNavBadge } from "@/components/pending-approvals-nav-badge";
import {
  SEARCH_DIALOG_STATES,
  useSearchDialogStore,
} from "@/components/search-dialog-store";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubItem,
  SidebarSeparator,
  useSidebar,
  useSidebarDialogFocus,
} from "@/components/sidebar";
import { SidebarEntityRow } from "@/components/sidebar-entity-row";
import { SidebarUserMenu } from "@/components/sidebar-user-menu";
import Tooltip from "@/components/tooltip";
import {
  getWorkspacePrimaryNavItems,
  primaryNavLayout,
  SIDEBAR_GROUPS_CLASS,
  type WorkspacePrimaryNavId,
} from "@/components/workspace-primary-nav";
import { CopyToMatterDialog } from "@/components/workspaces/copy-to-matter-dialog";
import type { CopyToMatterEntity } from "@/components/workspaces/copy-to-matter-dialog.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { MatterColorContextPicker } from "@/components/workspaces/matter-color-picker";
import {
  MatterMenuHeader,
  MatterMenuItems,
  useMatterActions,
} from "@/components/workspaces/matter-context-menu";
import { isTaskStatus } from "@/components/workspaces/tasks/task-detail-constants";
import { activeChatRunsOptions } from "@/features/chat/active-runs";
import { matterRunsByWorkspace } from "@/features/chat/active-runs.logic";
import type { MatterRuns } from "@/features/chat/active-runs.logic";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import { mergeGroupedChatThreadPages } from "@/features/chat/queries";
import {
  GUIDE_DRAWER_STATES,
  useGuideDrawerStore,
} from "@/features/guides/guide-drawer-store";
import type { GuideWorkspaceListState } from "@/features/guides/guide-help-drawer";
import { TimesheetsNavTimer } from "@/features/time-timers/global-timer";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useFormatHotkey } from "@/hooks/use-hydration-safe-hotkey-platform";
import { useInboxPreviewEnabled } from "@/hooks/use-inbox-preview";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingChromeEnabled } from "@/hooks/use-time-billing-preview";
import { useTimeChromeVisible } from "@/hooks/use-time-chrome-visible";
import { useFormatter } from "@/i18n/formatting-context";
import {
  rememberFrameHints,
  sidebarMatterRows,
} from "@/lib/account/presentation-prefs/frame-hints";
import { getBrowserPresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isPlaceholderThreadTitle } from "@/lib/chat-thread-title";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { useFindModalBoundary } from "@/lib/find-owner";
import { NAV_KEY } from "@/lib/hotkeys";
import { inboxCountOptions } from "@/lib/inbox/queries";
import { knowledgeSections } from "@/lib/knowledge/navigation";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { localISODate } from "@/lib/local-iso-date";
import type { fetchWorkspaceNavigationPage } from "@/lib/memory-api";
import {
  useCallerFeatureEnabled,
  useCallerFeaturesLoading,
} from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { useMatterNumberingEnabled } from "@/lib/organization/use-matter-numbering";
import { usePinnedStore } from "@/lib/pinned-store";
import { isPublicLawEnabled } from "@/lib/public-law-launch";
import { queryView } from "@/lib/query-view.logic";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/relative-time";
import type { EntityKind } from "@/lib/types";
import { useEffectiveHotkey } from "@/lib/use-effective-shortcuts";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { ENTITY_DRAG_TYPE } from "@/lib/workspaces/drag-constants";
import { useEntityDeletionStore } from "@/lib/workspaces/entity-deletion-store";
import { useUpdateWorkspace } from "@/lib/workspaces/mutations";
import {
  workspaceActivityOptions,
  workspacesKeys,
  workspacesNavigationOptions,
} from "@/lib/workspaces/queries";
import { navigateToWorkspaceFolder } from "@/lib/workspaces/reveal-navigation";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";
import { DEFAULT_WORKSPACE_VIEW_ID } from "@/lib/workspaces/view-params.logic";

// Lazy so the guides feature stays out of the shell bundle until the user
// opens Help. The spotlight engine remains a second, runner-owned lazy chunk.
const GuideHelpDrawer = frameDialog(async () => {
  const module = await import("@/features/guides/guide-help-drawer");
  return { default: module.GuideHelpDrawer };
}, controlledDialog("guides.help.buttonLabel"));

const SearchDialog = frameDialog(async () => {
  const module = await import("@/components/search-dialog");
  return { default: module.SearchDialog };
}, controlledDialog("workspaces.partSearch"));

// Hide scrollbars in the collapsed icon rail, where a track over the narrow
// icon strip reads as an artifact rather than chrome.
const SCROLLABLE_GROUP_CONTENT =
  "overflow-x-hidden overflow-y-auto group-data-[collapsible=icon]:[scrollbar-width:none] group-data-[collapsible=icon]:[&::-webkit-scrollbar]:hidden";

type SidebarMatterGroupsProps = {
  pinnedItems: React.ReactNode[];
  pinnedLabel: string;
  recentItems: React.ReactNode[];
  recentLabel: string;
};

export const SidebarMatterGroups = ({
  pinnedItems,
  pinnedLabel,
  recentItems,
  recentLabel,
}: SidebarMatterGroupsProps) => (
  <>
    {pinnedItems.length > 0 && (
      <SidebarGroup
        aria-label={pinnedLabel}
        className="max-h-1/2 min-h-0 flex-none"
        role="group"
      >
        <SidebarGroupLabel>{pinnedLabel}</SidebarGroupLabel>
        <SidebarGroupContent className={SCROLLABLE_GROUP_CONTENT}>
          <SidebarMenu>{pinnedItems}</SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    )}

    {recentItems.length > 0 && (
      <SidebarGroup
        aria-label={recentLabel}
        className="min-h-0 flex-1"
        role="group"
      >
        <SidebarGroupLabel>{recentLabel}</SidebarGroupLabel>
        <SidebarGroupContent className={SCROLLABLE_GROUP_CONTENT}>
          <SidebarMenu>{recentItems}</SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    )}
  </>
);

export const AppSidebar = ({ surface }: AppSidebarProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const formatHotkey = useFormatHotkey();
  const navigate = routeApi.useNavigate();
  const canCreateMatter = usePermissions({ workspace: ["create"] });
  const canUseStyleSets = usePermissions({ styleSet: ["use"] });
  const openCreateMatter = useCreateMatterStore((s) => s.openDialog);
  const { state, isMobile, setOpenMobile } = useSidebar();
  const isCollapsed = state === "collapsed" && !isMobile;
  const router = useRouter();
  // On compact layouts the sidebar is a sheet over the page, so a navigation
  // started from it would land behind it. Close it once the new location
  // resolves, whichever item (link, button or matter sub-row) started it.
  useMountEffect(() =>
    router.subscribe("onResolved", ({ hrefChanged }) => {
      if (hrefChanged) {
        setOpenMobile(false);
      }
    }),
  );
  const publicLawEnabled = isPublicLawEnabled();
  const inboxPreviewEnabled = useInboxPreviewEnabled();
  const timeBillingPreviewEnabled = useTimeBillingChromeEnabled();
  const timeChromeVisible = useTimeChromeVisible();
  const canReadTimeEntries = usePermissions({ timeEntry: ["read"] });
  const canReadInvoices = usePermissions({ billing: ["read"] });
  const legalListsEnabled = useCallerFeatureEnabled(CALLER_FEATURE.legalLists);
  const areCallerFeaturesLoading = useCallerFeaturesLoading();
  const matterPageLinks = getMatterPageLinks({
    canReadInvoices,
    canReadTimeEntries,
    legalListsEnabled,
    timeBillingPreviewEnabled,
  });
  const primaryNavItems = getWorkspacePrimaryNavItems({
    includeInbox: inboxPreviewEnabled,
    includePublicLaw: publicLawEnabled,
    includeTimesheets: timeChromeVisible,
    publicKnowledge: isPublicKnowledgeEnabled(),
  });
  const user = useAuthenticatedUser();

  const {
    trigger: searchTrigger,
    finalFocus: searchFinalFocus,
    popupRef: searchPopup,
    rememberItem: searchRememberItem,
    rememberShortcut: searchRememberShortcut,
  } = useSidebarDialogFocus(useSearchDialogStore.subscribe);
  const {
    trigger: helpTrigger,
    finalFocus: helpFinalFocus,
    popupRef: helpPopup,
    rememberItem: helpRememberItem,
  } = useSidebarDialogFocus(useGuideDrawerStore.subscribe);
  const searchState = useSearchDialogStore((store) => store.state);
  const searchHandOff = useSearchDialogStore((store) => store.handOff);
  const setSearchOpen = useSearchDialogStore((store) => store.setOpen);
  const toggleSearch = useSearchDialogStore((store) => store.toggle);
  useFindModalBoundary(searchState === SEARCH_DIALOG_STATES.open);
  const guideDrawerAttentionSequence = useGuideDrawerStore(
    (store) => store.attentionSequence,
  );
  const guideDrawerState = useGuideDrawerStore((store) => store.state);
  const openGuideDrawer = useGuideDrawerStore((store) => store.open);
  const setGuideDrawerOpen = useGuideDrawerStore((store) => store.setOpen);
  const [pendingEntityDrop, setPendingEntityDrop] =
    useState<PendingEntityDrop | null>(null);
  const { pinnedOrder, pinnedIds, togglePin, reorderPinned } = usePinnedStore(
    useShallow((s) => ({
      pinnedOrder: s.pinnedOrder,
      pinnedIds: s.pinnedIds,
      togglePin: s.togglePin,
      reorderPinned: s.reorder,
    })),
  );
  const {
    data: workspacesData,
    isPending: workspacesPending,
    isError: workspacesFailed,
    isFetching: workspacesFetching,
    refetch: refetchWorkspaces,
  } = useChromeQuery(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  );
  const inboxQuery = useChromeQuery({
    ...inboxCountOptions(user.activeOrganizationId, user.id),
    enabled: inboxPreviewEnabled,
  });
  const inboxView = queryView(inboxQuery);
  // This badge decorates an always-available inbox link; hide it when the count cannot be read.
  const openInboxCount =
    inboxView.type === "items" ? inboxView.items.needsYou : 0;
  const mounted = useHasMounted();
  const groupedThreadsQuery = useInfiniteQuery({
    ...groupedChatThreadsOptions({
      activeOrganizationId: user.activeOrganizationId,
      userId: user.id,
    }),
    enabled: mounted,
  });
  const groupedThreadsView = queryView(groupedThreadsQuery);
  // Thread activity only orders the matter shortcuts; the matter list remains independently available.
  const groupedChatThreads = mergeGroupedChatThreadPages(
    groupedThreadsView.type === "items"
      ? groupedThreadsView.items.pages
      : undefined,
  );
  const chatActivityByWorkspaceId = chatActivityByWorkspace(groupedChatThreads);
  const activeRunsView = queryView(
    useChromeQuery(
      activeChatRunsOptions({
        activeOrganizationId: user.activeOrganizationId,
        userId: user.id,
      }),
    ),
  );
  // Run marks decorate matters that are listed anyway; an unreadable list
  // shows no marks rather than holding the matters back.
  const runsByWorkspaceId = matterRunsByWorkspace(
    activeRunsView.type === "items" ? activeRunsView.items : [],
  );
  const workspaces = workspacesData?.workspaces;
  const guideWorkspaceList = ((): GuideWorkspaceListState => {
    if (workspacesPending) {
      return { status: "pending" };
    }
    if (workspacesFailed) {
      return {
        status: "failed",
        isRetrying: workspacesFetching,
        retry: () => {
          detached(refetchWorkspaces(), "app-sidebar.retry-workspaces");
        },
      };
    }
    return { status: "ready" };
  })();

  const guidanceMatch = useMatch({
    from: "/_protected/guidance/$guidanceId",
    shouldThrow: false,
  });
  const workspaceMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId",
    shouldThrow: false,
  });
  const workspaceChatMatch = useMatch({
    from: "/_protected/chat/workspaces/$workspaceId/$threadId",
    shouldThrow: false,
  });
  const activeWorkspaceId = resolveSidebarWorkspaceId({
    chatWorkspaceId: workspaceChatMatch?.params.workspaceId,
    workspaceId: workspaceMatch?.params.workspaceId,
  });
  const handleCreateWorkspace = (opener?: HTMLElement) => {
    if (!canCreateMatter) {
      return;
    }
    openCreateMatter(opener ? { opener } : undefined);
  };

  // The delete + toast + cache invalidation are owned by the shared
  // matter menu (useMatterActions). The sidebar only needs to leave the
  // matter route when the matter the user is viewing is the one deleted.
  const handleMatterDeleted = (workspaceId: string) => {
    if (workspaceMatch?.params.workspaceId === workspaceId) {
      detached(navigate({ to: "/workspaces" }), "app-sidebar.navigate");
    }
  };

  // Opens the copy/move dialog pre-targeted to the matter an entity was
  // dropped onto. The source workspace is the matter currently open (entities
  // can only be dragged from the open matter's table). Skips no-op drops onto
  // the same matter the entity already lives in.
  const handleEntityDropOnMatter = (
    targetWorkspaceId: string,
    entities: CopyToMatterEntity[],
  ) => {
    if (!activeWorkspaceId || targetWorkspaceId === activeWorkspaceId) {
      return;
    }
    if (entities.length === 0) {
      return;
    }
    setPendingEntityDrop({
      sourceWorkspaceId: activeWorkspaceId,
      targetWorkspaceId,
      entities,
    });
  };

  const searchHotkey = useEffectiveHotkey("search");
  useHotkey(searchHotkey, (event) => {
    if (searchState !== SEARCH_DIALOG_STATES.open) {
      searchRememberShortcut(event);
    }
    toggleSearch();
  });

  useHotkey(useEffectiveHotkey("newMatter"), () => {
    handleCreateWorkspace();
  });

  const pinned = (() => {
    if (!workspaces) {
      return [];
    }
    const wsMap = new Map<string, (typeof workspaces)[number]>(
      workspaces.map((ws) => [ws.id, ws]),
    );
    return pinnedOrder
      .map((id) => wsMap.get(id))
      .filter((ws) => ws !== undefined);
  })();

  const recents = workspaces
    ? selectRecentWorkspaces({
        activeWorkspaceId,
        chatActivityByWorkspaceId,
        limit: RECENTS_LIMIT,
        pinnedIds,
        workspaces,
      })
    : [];

  const [matterExpansion, setMatterExpansion] = useState<MatterExpansion>({
    type: "automatic",
  });
  const activeMatterIsVisible = [...pinned, ...recents].some(
    (workspace) => workspace.id === activeWorkspaceId,
  );
  const automaticExpandedMatterId = resolveAutomaticExpandedMatterId({
    activeMatterIsVisible,
    activeWorkspaceId,
  });
  const expandedMatterId =
    matterExpansion.type === "automatic"
      ? automaticExpandedMatterId
      : matterExpansion.workspaceId;

  // The matter open at the last page load unfolds to the room it took then, so
  // the matters below it are in their place before its rows are read.
  const [firstPaint] = useState(() => {
    const { matterRoom, matterRows } = getBrowserPresentationPrefs();
    return {
      activeWorkspaceId,
      room: matterRoom,
      unfoldedRow: matterRows.search(/[PR]/u),
    };
  });
  const matterIds = [...pinned, ...recents].map(({ id }): string => id);
  const roomFor = (workspaceId: string): number =>
    firstPaint.activeWorkspaceId === workspaceId &&
    matterIds.indexOf(workspaceId) === firstPaint.unfoldedRow
      ? firstPaint.room
      : 0;
  const [unfoldedHeight, setUnfoldedHeight] = useState(0);
  const mattersRead = workspaces !== undefined;
  const matterRows = sidebarMatterRows({
    pinned: pinned.length,
    recent: recents.length,
    unfoldedRow:
      expandedMatterId === null ? -1 : matterIds.indexOf(expandedMatterId),
  });
  useExternalSyncEffect(() => {
    // The rail has no unfolded matter and the phone's sheet is no first paint.
    if (mattersRead && !isCollapsed && !isMobile) {
      rememberFrameHints({ matterRoom: unfoldedHeight, matterRows });
    }
  }, [isCollapsed, isMobile, matterRows, mattersRead, unfoldedHeight]);

  const toggleMatterExpansion = (workspaceId: string) => {
    setMatterExpansion({
      type: "selected",
      workspaceId: expandedMatterId === workspaceId ? null : workspaceId,
    });
  };

  // Hold-to-reveal nav badges (Control on Mac, Alt on Win/Linux)
  const [showNavBadges, setShowNavBadges] = useState(false);

  const showBadges = useDebouncedCallback(
    () => setShowNavBadges(true),
    HOLD_DELAY_MS,
  );

  useExternalSyncEffect(() => {
    const hideBadges = () => {
      showBadges.cancel();
      setShowNavBadges(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === NAV_KEY && !event.repeat) {
        showBadges();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === NAV_KEY) {
        hideBadges();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hideBadges();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", hideBadges);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", hideBadges);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      showBadges.cancel();
    };
  }, [showBadges]);

  type NavTarget = {
    action: () => void;
  };

  type FixedNavTarget = NavTarget & {
    contextMenu: NavContextMenuConfig;
  };

  const recentMatterAction = (ws: MatterIdentity): ContextAction => ({
    id: ws.id,
    label: ws.name,
    icon: <MatterIcon className="size-4 shrink-0" matter={ws} />,
    onClick: () => {
      detached(
        navigate(resolveMatterNavigationTarget(ws)),
        "app-sidebar.navigate",
      );
    },
  });

  const openChat = () => {
    detached(navigate({ to: "/chat" }), "app-sidebar.navigate");
  };

  const knowledgeRecents: ContextAction[] = [];
  for (const s of knowledgeSections) {
    if (s.key === "styles" && !canUseStyleSets) {
      continue;
    }
    const Icon = s.icon;
    knowledgeRecents.push({
      id: s.key,
      label: t(s.titleKey),
      icon: <Icon />,
      onClick: () => {
        detached(navigate({ to: s.to }), "app-sidebar.navigate");
      },
    });
  }

  const openSidebarSearch = () => {
    searchRememberItem();
    setSearchOpen(true);
  };
  const fixedNavTargetsById = {
    search: {
      action: openSidebarSearch,
      contextMenu: {
        primaryAction: {
          id: "search-primary",
          label: t("navigation.search"),
          icon: <SearchIcon />,
          onClick: openSidebarSearch,
        },
      },
    },
    chat: {
      action: openChat,
      contextMenu: {
        primaryAction: {
          id: "chat-primary",
          label: t("chat.newChat"),
          icon: <NewChatIcon />,
          onClick: openChat,
        },
      },
    },
    inbox: {
      action: () => {
        detached(navigate({ to: "/inbox" }), "app-sidebar.navigate");
      },
      contextMenu: {},
    },
    matters: {
      action: () => {
        detached(navigate({ to: "/workspaces" }), "app-sidebar.navigate");
      },
      contextMenu: {
        primaryAction: {
          id: "matters-primary",
          label: t("common.newMatter"),
          icon: <PlusIcon />,
          onClick: handleCreateWorkspace,
        },
        recents: recents.slice(0, 3).map(recentMatterAction),
      },
    },
    timesheets: {
      action: () => {
        detached(
          navigate({ to: "/time", search: { date: localISODate() } }),
          "app-sidebar.navigate",
        );
      },
      contextMenu: {},
    },
    caseLaw: {
      action: () => {
        detached(navigate({ to: "/law/cases" }), "app-sidebar.navigate");
      },
      contextMenu: {},
    },
    knowledge: {
      action: () => {
        detached(navigate({ to: "/knowledge" }), "app-sidebar.navigate");
      },
      contextMenu: {
        recents: knowledgeRecents,
      },
    },
    contacts: {
      action: () => {
        detached(navigate({ to: "/contacts" }), "app-sidebar.navigate");
      },
      contextMenu: {
        primaryAction: {
          id: "contacts-primary",
          label: t("navigation.contacts"),
          icon: <UsersIcon />,
          onClick: () => {
            detached(navigate({ to: "/contacts" }), "app-sidebar.navigate");
          },
        },
      },
    },
  } satisfies Record<WorkspacePrimaryNavId, FixedNavTarget>;

  const { groups, hasBell } = primaryNavLayout(primaryNavItems);
  const searchTooltip = (
    <>
      {t("navigation.search")} <kbd>{formatHotkey(searchHotkey)}</kbd>
    </>
  );

  const fixedNavTargets = primaryNavItems.map(
    (item) => fixedNavTargetsById[item.id],
  );

  const navTargets: NavTarget[] = [
    ...fixedNavTargets,
    ...pinned.slice(0, 3).map((ws): NavTarget => ({
      action: () => {
        detached(
          navigate(resolveMatterNavigationTarget(ws)),
          "app-sidebar.navigate",
        );
      },
    })),
  ];

  const runNavTarget = useLatestCallback((index: number): boolean => {
    const navTarget = navTargets.at(index);
    if (!navTarget) {
      return false;
    }
    navTarget.action();
    return true;
  });

  useExternalSyncEffect(() => {
    if (!showNavBadges) {
      return undefined;
    }

    const handler = (e: KeyboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      const digit = Number.parseInt(e.key, 10);
      if (Number.isNaN(digit)) {
        return;
      }
      if (digit >= 1 && runNavTarget(digit - 1)) {
        e.preventDefault();
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [showNavBadges, runNavTarget]);

  const navigation = (
    <Sidebar
      {...appSidebarSurfaceProps(surface)}
      collapsible="icon"
      dialogOpen={
        searchState === SEARCH_DIALOG_STATES.open ||
        guideDrawerState === GUIDE_DRAWER_STATES.open
      }
    >
      <AppSidebarHeader />

      <SidebarContent>
        {/* Top navigation */}
        <SidebarGroup className={SIDEBAR_GROUPS_CLASS}>
          {groups.map(({ id, rows }) => (
            <SidebarMenu key={id}>
              {rows.map((item) => {
                const Icon = item.icon;
                const label = t(item.labelKey);
                const navTarget = fixedNavTargetsById[item.id];
                const control = () => {
                  if (item.kind === "action") {
                    return (
                      <SidebarMenuButton
                        aria-label={label}
                        ref={searchTrigger}
                        onClick={containedEventHandler(() =>
                          navTarget.action(),
                        )}
                        tooltip={{ children: searchTooltip }}
                      >
                        <Icon />
                        <span>{label}</span>
                      </SidebarMenuButton>
                    );
                  }
                  if (item.id === "chat") {
                    return (
                      <SidebarMenuButton
                        asChild
                        tooltip={label}
                        variant="outline"
                      >
                        <Link activeOptions={{ exact: true }} to={item.to}>
                          <Icon />
                          <span>{label}</span>
                        </Link>
                      </SidebarMenuButton>
                    );
                  }
                  return (
                    <SidebarMenuButton asChild tooltip={label}>
                      <Link
                        data-active={
                          item.id === "caseLaw" && guidanceMatch !== undefined
                            ? true
                            : undefined
                        }
                        activeOptions={
                          item.id === "matters"
                            ? { exact: false, includeSearch: false }
                            : {}
                        }
                        activeProps={{ "data-active": true }}
                        to={item.to}
                      >
                        <Icon />
                        <span>{label}</span>
                      </Link>
                    </SidebarMenuButton>
                  );
                };
                return (
                  <NavContextMenu key={item.id} config={navTarget.contextMenu}>
                    {control()}
                    {(() => {
                      if (showNavBadges) {
                        return (
                          <NavBadge className="top-1.5" digit={item.digit} />
                        );
                      }
                      if (item.kind === "action") {
                        return (
                          <SidebarMenuBadge>
                            <Kbd variant="plain">
                              {formatHotkey(searchHotkey)}
                            </Kbd>
                          </SidebarMenuBadge>
                        );
                      }
                      if (item.id === "timesheets") {
                        return (
                          <PendingApprovalsNavBadge
                            organizationId={user.activeOrganizationId}
                            userId={user.id}
                          />
                        );
                      }
                      if (item.id === "inbox" && openInboxCount > 0) {
                        return (
                          <SidebarMenuBadge>
                            <span className="text-muted-foreground text-3xs tabular-nums">
                              {format.number(openInboxCount)}
                            </span>
                          </SidebarMenuBadge>
                        );
                      }
                      return null;
                    })()}
                    {item.id === "timesheets" && <TimesheetsNavTimer />}
                  </NavContextMenu>
                );
              })}
            </SidebarMenu>
          ))}
        </SidebarGroup>

        <SidebarSeparator />

        {/* Right-click anywhere below to create a new matter */}
        <SidebarContextArea
          canCreateWorkspace={canCreateMatter}
          onCreateWorkspace={handleCreateWorkspace}
        >
          <SidebarMatterGroups
            pinnedLabel={t("navigation.pinned")}
            pinnedItems={pinned.map((ws, i) => (
              <MatterItem
                activeOrganizationId={user.activeOrganizationId}
                userId={user.id}
                isActive={activeWorkspaceId === ws.id}
                isExpanded={!isCollapsed && expandedMatterId === ws.id}
                isPinned
                key={ws.id}
                navBadge={
                  showNavBadges && i < 3
                    ? primaryNavItems.length + 1 + i
                    : undefined
                }
                onDeleted={handleMatterDeleted}
                onEntityDrop={handleEntityDropOnMatter}
                onExpandedChange={() => toggleMatterExpansion(ws.id)}
                onReorder={reorderPinned}
                arePageLinksLoading={areCallerFeaturesLoading}
                pageLinks={matterPageLinks}
                onTogglePin={togglePin}
                onUnfolded={setUnfoldedHeight}
                unfoldedRoom={roomFor(ws.id)}
                runs={runsByWorkspaceId.get(ws.id)}
                workspace={ws}
              />
            ))}
            recentLabel={t("navigation.recentMatters")}
            recentItems={recents.map((ws) => (
              <MatterItem
                activeOrganizationId={user.activeOrganizationId}
                userId={user.id}
                isActive={activeWorkspaceId === ws.id}
                isExpanded={!isCollapsed && expandedMatterId === ws.id}
                key={ws.id}
                onDeleted={handleMatterDeleted}
                onEntityDrop={handleEntityDropOnMatter}
                onExpandedChange={() => toggleMatterExpansion(ws.id)}
                arePageLinksLoading={areCallerFeaturesLoading}
                pageLinks={matterPageLinks}
                onTogglePin={togglePin}
                onUnfolded={setUnfoldedHeight}
                unfoldedRoom={roomFor(ws.id)}
                runs={runsByWorkspaceId.get(ws.id)}
                workspace={ws}
              />
            ))}
          />
        </SidebarContextArea>
      </SidebarContent>

      {/* User avatar at bottom */}
      <SidebarFooter>
        <SidebarMenu>
          {/* On compact layouts the page's own bar carries the bell. */}
          {hasBell && !isMobile && (
            <SidebarMenuItem>
              <NotificationBell placement="sidebar" />
            </SidebarMenuItem>
          )}
          <SidebarMenuItem>
            <SidebarMenuButton
              aria-expanded={guideDrawerState === GUIDE_DRAWER_STATES.open}
              aria-haspopup="dialog"
              className="relative"
              ref={helpTrigger}
              onClick={containedEventHandler(() => {
                helpRememberItem();
                openGuideDrawer();
              })}
              size="sm"
              tooltip={t("guides.help.buttonLabel")}
            >
              {guideDrawerAttentionSequence > 0 && (
                <span
                  aria-hidden
                  className="bg-primary/12 animate-attention-flash-twice pointer-events-none absolute inset-0 opacity-0 motion-reduce:animate-none"
                  key={guideDrawerAttentionSequence}
                />
              )}
              <CircleHelpIcon className="relative size-4" />
              <span className="relative">{t("guides.help.buttonLabel")}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarUserMenu user={user} />
        </SidebarMenu>
      </SidebarFooter>

      {pendingEntityDrop && (
        <CopyToMatterDialog
          entities={pendingEntityDrop.entities}
          initialTargetWorkspaceId={pendingEntityDrop.targetWorkspaceId}
          onOpenChange={(open) => {
            if (!open) {
              setPendingEntityDrop(null);
            }
          }}
          open
          sourceWorkspaceId={pendingEntityDrop.sourceWorkspaceId}
        />
      )}
    </Sidebar>
  );
  return (
    <>
      {navigation}
      {guideDrawerState !== GUIDE_DRAWER_STATES.idle && (
        <GuideHelpDrawer
          finalFocus={helpFinalFocus}
          popupRef={helpPopup}
          onOpenChange={setGuideDrawerOpen}
          open={guideDrawerState === GUIDE_DRAWER_STATES.open}
          workspaceId={activeWorkspaceId ?? workspaces?.at(0)?.id}
          workspaceList={guideWorkspaceList}
        />
      )}
      {/* Retain the dialog after first opening so its close-completion actions run. */}
      {searchState !== SEARCH_DIALOG_STATES.idle && (
        <SearchDialog
          finalFocus={searchFinalFocus}
          popupRef={searchPopup}
          initialQuery={searchHandOff.query}
          key={searchHandOff.id}
          onOpenChange={setSearchOpen}
          open={searchState === SEARCH_DIALOG_STATES.open}
        />
      )}
    </>
  );
};

const RECENTS_LIMIT = 5;
const HOLD_DELAY_MS = 500;

type MatterExpansion =
  { type: "automatic" } | { type: "selected"; workspaceId: string | null };

// Pinned workspaces are local UI state until backend user preferences or a
// workspace-member `pinned` flag exists.

/**
 * Minimum shape required to identify and render a matter.
 * Any component or function that represents a matter must
 * accept this type so `MatterIcon` always has a color.
 */
type MatterIdentity = {
  status: Awaited<
    ReturnType<typeof fetchWorkspaceNavigationPage>
  >["workspaces"][number]["status"];
  defaultViewId?: string | null;
  id: string;
  name: string;
  color: string | null;
};

type ContextAction = {
  id: string;
  label: string;
  icon: React.ReactNode;
  onClick: (opener?: HTMLElement) => void;
  variant?: "destructive";
};

type NavContextMenuConfig = {
  primaryAction?: ContextAction;
  recents?: ContextAction[];
};

const NavContextMenu = ({
  config,
  children,
}: {
  config: NavContextMenuConfig;
  children: React.ReactNode;
}): React.ReactNode => {
  const hasRecents = (config.recents?.length ?? 0) > 0;
  const hasContent = config.primaryAction !== undefined || hasRecents;

  if (!hasContent) {
    return <SidebarMenuItem>{children}</SidebarMenuItem>;
  }

  const actions: EntityAction[] = [
    ...(config.primaryAction
      ? [
          {
            label: config.primaryAction.label,
            icon: config.primaryAction.icon,
            onClick: () => config.primaryAction?.onClick(undefined),
          },
        ]
      : []),
    ...(config.recents
      ? config.recents.map((item, idx) => ({
          label: item.label,
          icon: item.icon,
          ...(item.variant ? { variant: item.variant } : {}),
          ...(idx === 0 && config.primaryAction !== undefined
            ? { separatorBefore: true }
            : {}),
          onClick: () => item.onClick(undefined),
        }))
      : []),
  ];

  return (
    <EntityActions
      actions={actions}
      label={config.primaryAction?.label ?? config.recents?.[0]?.label ?? ""}
      render={<SidebarMenuItem />}
    >
      {children}
    </EntityActions>
  );
};

const NavBadge = ({
  className,
  digit,
}: {
  className?: string;
  digit: number;
}) => (
  <SidebarMenuBadge className={className}>
    <kbd className="animate-in bg-muted text-muted-foreground fade-in text-3xs rounded-sm border px-1.5 py-0.5 duration-150 motion-reduce:animate-none">
      {digit}
    </kbd>
  </SidebarMenuBadge>
);

type PendingEntityDrop = {
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  entities: CopyToMatterEntity[];
};

type AppSidebarProps = { surface: AppSidebarSurface };
type MatterItemProps = {
  activeOrganizationId: string;
  userId: string;
  workspace: MatterIdentity & {
    reference: string | null;
    client?: { id: string; displayName: string } | null;
    lastActivityAt: Date;
  };
  isActive: boolean;
  isPinned?: boolean;
  isExpanded: boolean;
  /** The links are still being decided, so the matter does not open yet. */
  arePageLinksLoading?: boolean | undefined;
  pageLinks: MatterPageLink[];
  onExpandedChange: () => void;
  /** The height its rows take once they are read. */
  onUnfolded?: ((height: number) => void) | undefined;
  /** The height to keep for its rows until they are read; 0 keeps none. */
  unfoldedRoom?: number | undefined;
  onTogglePin: (id: string) => void;
  /** Navigate-away (or other cleanup) after the matter is deleted; the
   *  delete itself is owned by the shared menu via useMatterActions. */
  onDeleted: (id: string) => void;
  onReorder?: (draggedId: string, targetId: string) => void;
  /** Drop an entity dragged from the open matter's table onto this matter to
   *  open the copy/move dialog pre-targeted here. */
  onEntityDrop?: (
    targetWorkspaceId: string,
    entities: CopyToMatterEntity[],
  ) => void;
  navBadge?: number | undefined;
  /** What the reader's chats in this matter are doing; absent when none are open. */
  runs: MatterRuns | undefined;
};

const MATTER_DRAG_TYPE = "stella/pinned-matter-id";
/**
 * What stands at a row's end starts out over the row's icon while the sidebar
 * is still narrow, so it waits as long as the names do.
 */
const ROW_END_ARRIVAL_CLASS =
  "animate-in fade-in-0 fill-mode-backwards animation-delay-75 animation-duration-150 motion-reduce:animate-none";

// The entity drag payload shape produced by row-cells.tsx `getInitialData`.
// Matched structurally off the untrusted drop data before mapping into the
// dialog's `CopyToMatterEntity`.
type DraggedEntityPayload = {
  entityId: string;
  name: string;
  kind: EntityKind;
  /** Ancestor entity IDs (immediate parent up to the root), resolved by the
   *  drag source against the full tree so the chain crosses unselected
   *  intermediate folders. Older drag payloads may omit it. */
  ancestorIds?: string[];
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isDraggedEntityPayload = (
  value: unknown,
): value is DraggedEntityPayload => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "entityId" in value &&
    typeof value.entityId === "string" &&
    "name" in value &&
    typeof value.name === "string" &&
    "kind" in value &&
    typeof value.kind === "string"
  );
};

// Maps the entity drag payload into the `CopyToMatterEntity` shape the
// copy/move dialog consumes. The payload comes from our own draggable, so only
// the array structure is validated.
const toCopyToMatterEntities = (raw: unknown): CopyToMatterEntity[] => {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: CopyToMatterEntity[] = [];
  for (const item of raw) {
    if (!isDraggedEntityPayload(item)) {
      continue;
    }
    result.push({
      entityId: item.entityId,
      entityName: item.name,
      kind: item.kind,
      ancestorIds: isStringArray(item.ancestorIds) ? item.ancestorIds : [],
    });
  }
  return result;
};

/**
 * The room a matter's row keeps at its end. The pin and menu buttons show on
 * hover, on focus and under a finger, so only then does the name give way to
 * them; the chevron is always there.
 */
const matterRowInsetClass = ({
  actionsStayVisible,
  hasExpandableContent,
}: {
  actionsStayVisible: boolean;
  hasExpandableContent: boolean;
}) => {
  if (hasExpandableContent) {
    return actionsStayVisible
      ? "pe-20"
      : "pe-7 group-focus-within/menu-item:pe-20 group-hover/menu-item:pe-20 pointer-coarse:pe-20";
  }
  return actionsStayVisible
    ? "pe-12"
    : "pe-2 group-focus-within/menu-item:pe-12 group-hover/menu-item:pe-12 pointer-coarse:pe-12";
};

export const MatterItem = ({
  activeOrganizationId,
  workspace: ws,
  isActive,
  arePageLinksLoading = false,
  isExpanded,
  pageLinks,
  isPinned: _isPinnedProp,
  onTogglePin,
  onDeleted,
  onReorder,
  onEntityDrop,
  onExpandedChange,
  onUnfolded,
  navBadge,
  runs,
  unfoldedRoom = 0,
  userId,
}: MatterItemProps) => {
  // The matter's expenses are a tab of its timesheets, at their own address.
  const showsExpenses = useMatch({
    from: "/_protected/workspaces/$workspaceId/expenses",
    select: ({ params }) => params.workspaceId === ws.id,
    shouldThrow: false,
  });
  // Read pin state directly from the store so the menu label
  // updates immediately after toggling (the prop may be stale
  // while the popover is open).
  const showMatterNumber = useMatterNumberingEnabled();
  const isPinned = usePinnedStore((s) => s.isPinned(ws.id));
  const pinAttention = usePinnedStore((s) =>
    s.pinAttention.type === "pending" && s.pinAttention.matterId === ws.id
      ? s.pinAttention
      : null,
  );
  const acknowledgePinAttention = usePinnedStore(
    (s) => s.acknowledgePinAttention,
  );
  const t = useTranslations();
  const { state, setOpen, isMobile } = useSidebar();
  const [menuOpen, setMenuOpen] = useState(false);
  const [ctxAnchor, setCtxAnchor] = useState<{
    getBoundingClientRect: () => DOMRect;
  } | null>(null);
  const updateWorkspace = useUpdateWorkspace();
  const dropRef = useRef<HTMLLIElement>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [isEntityDropTarget, setIsEntityDropTarget] = useState(false);
  const rename = useInlineRename({
    initial: ws.name,
    onCommit: (value, { setError }) => {
      if (updateWorkspace.isPending) {
        setError(t("errors.actionFailed"));
        return;
      }
      updateWorkspace.mutate({
        workspaceId: ws.id,
        update: { type: "name", value },
      });
    },
  });

  // Read whatever the activity query has already cached for this matter without
  // ever issuing a request: the expanded row owns the fetch, so `enabled: false`
  // keeps the sidebar at its current request count while still re-rendering the
  // disclosure once that fetch resolves.
  const {
    data: cachedActivity,
    fetchStatus: activityFetchStatus,
    status: activityStatus,
  } = useInfiniteQuery({
    ...workspaceActivityOptions({
      activeOrganizationId,
      key: { userId, workspaceId: ws.id },
    }),
    enabled: false,
  });
  // `invalidateQueries` does not refetch a disabled observer, so the cached
  // pages can outlive the matter they describe. The invalidation flag lives on
  // the cache entry rather than the observer result, so read it from there.
  const queryClient = useQueryClient();
  const activityQueryKey = workspacesKeys.activity(activeOrganizationId, {
    userId,
    workspaceId: ws.id,
  });
  const activityQueryHash = hashKey(activityQueryKey);
  const activityIsInvalidated = useSyncExternalStore(
    (onStoreChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === activityQueryHash) {
          onStoreChange();
        }
      }),
    () => queryClient.getQueryState(activityQueryKey)?.isInvalidated ?? false,
    () => false,
  );
  const activityIsKnownEmpty = matterActivityIsKnownEmpty({
    isInvalidated: activityIsInvalidated,
    pages: cachedActivity?.pages.map((page) => ({
      ...page,
      items: page.items.filter(matterActivityItemVisible),
    })),
    status: activityStatus,
  });
  const hasExpandableContent = !activityIsKnownEmpty || pageLinks.length > 0;
  // How many rows a matter opens to is unknown until its pages and activity
  // are read, so
  // it opens then, at its full height: rows that come one read later would
  // move every matter below a second time. Offline there is nothing to wait
  // for, and its pages still open.
  const isOpening =
    arePageLinksLoading ||
    (activityStatus === "pending" && activityFetchStatus !== "paused");

  const [rows, setRows] = useState<HTMLDivElement | null>(null);
  const unfoldedHeight = useObservedValue<HTMLDivElement, number>(
    rows,
    (node, emit) => {
      const measure = () => emit(Math.round(node.offsetHeight));
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    },
    [],
    0,
  );
  useExternalSyncEffect(() => {
    if (isExpanded && !isOpening) {
      onUnfolded?.(unfoldedHeight);
    }
  }, [isExpanded, isOpening, onUnfolded, unfoldedHeight]);

  const canDrag = isPinned && !!onReorder;
  const isCollapsed = state === "collapsed" && !isMobile;
  const runCounts = useRunCounts(runs);

  // A pin that asks for attention flashes the row while it is pending; the
  // flash acknowledges it when it has played, so a later mount does not
  // replay it.
  const pinFlashSequence =
    isPinned && pinAttention !== null ? pinAttention.sequence : null;

  const handleReorder = useLatestCallback(
    (draggedId: string, targetId: string) => {
      onReorder?.(draggedId, targetId);
    },
  );

  const handleEntityDrop = useLatestCallback(
    (entities: CopyToMatterEntity[]) => {
      onEntityDrop?.(ws.id, entities);
    },
  );

  // Entity drops (files from the open matter's table) are accepted on every
  // matter row; the pinned-reorder draggable + drop target only attaches to
  // draggable (pinned) rows.
  useExternalSyncEffect(() => {
    const el = dropRef.current;
    if (!el) {
      return undefined;
    }

    // A single drop target per element (pragmatic-drag-and-drop forbids more
    // than one) that dispatches by drag type: entity drops (copy/move) on
    // every row, matter-reorder only on draggable (pinned) rows.
    const dropTarget = dropTargetForElements({
      element: el,
      canDrop: ({ source }) => {
        const type = source.data["type"];
        if (type === ENTITY_DRAG_TYPE) {
          // Only entity drags that carry a usable transfer payload (the table
          // rows) are droppable; ENTITY_DRAG_TYPE drags without an `entities`
          // array (e.g. calendar chips) must not highlight as valid targets.
          return toCopyToMatterEntities(source.data["entities"]).length > 0;
        }
        return (
          canDrag &&
          type === MATTER_DRAG_TYPE &&
          source.data["matterId"] !== ws.id
        );
      },
      getData: ({ source }) =>
        withDropAnnouncementData(
          {},
          {
            type:
              source.data["type"] === MATTER_DRAG_TYPE ? "reorder" : "action",
            name: ws.name,
          },
        ),
      onDragEnter: ({ source }) => {
        if (source.data["type"] === ENTITY_DRAG_TYPE) {
          setIsEntityDropTarget(true);
        } else {
          setIsDropTarget(true);
        }
      },
      onDragLeave: ({ source }) => {
        if (source.data["type"] === ENTITY_DRAG_TYPE) {
          setIsEntityDropTarget(false);
        } else {
          setIsDropTarget(false);
        }
      },
      onDrop: ({ source }) => {
        if (source.data["type"] === ENTITY_DRAG_TYPE) {
          setIsEntityDropTarget(false);
          const entities = toCopyToMatterEntities(source.data["entities"]);
          if (entities.length === 0) {
            return;
          }
          handleEntityDrop(entities);
          return;
        }
        setIsDropTarget(false);
        const draggedId = source.data["matterId"];
        if (typeof draggedId !== "string" || draggedId === ws.id) {
          return;
        }
        handleReorder(draggedId, ws.id);
      },
    });

    if (!canDrag) {
      return dropTarget;
    }

    return combine(
      dropTarget,
      draggable({
        element: el,
        getInitialData: () =>
          withDragAnnouncementData(
            { type: MATTER_DRAG_TYPE, matterId: ws.id },
            ws.name,
          ),
      }),
    );
  }, [ws.id, ws.name, canDrag, handleReorder, handleEntityDrop]);

  const relTime = formatRelativeTime(ws.lastActivityAt);
  const navigationTarget = resolveMatterNavigationTarget(ws);

  const startRename = () => {
    setMenuOpen(false);
    setCtxAnchor(null);

    if (isCollapsed) {
      setOpen(true);
      // The sidebar needs a frame to expand before the input can
      // mount visibly; deferring `startEditing` keeps the rename
      // affordance lined up with the now-revealed row.
      window.requestAnimationFrame(() => rename.startEditing());
      return;
    }

    rename.startEditing();
  };

  const { callbacks, dialogs } = useMatterActions(
    {
      id: ws.id,
      name: ws.name,
      color: ws.color,
      client: ws.client ?? null,
      isArchived: ws.status === WORKSPACE_STATUS.archived,
    },
    { onRename: startRename, onDeleted: () => onDeleted(ws.id) },
  );

  const [matterReturnFocus, setMatterReturnFocus] =
    useState<HTMLElement | null>(null);
  const handleMatterContextMenu = ({
    anchor,
    returnFocus,
    event,
  }: ContextMenuSurfaceOpenEvent) => {
    const control =
      returnFocus ?? event.currentTarget.querySelector("button,a[href]");
    setMatterReturnFocus(control instanceof HTMLElement ? control : null);
    setCtxAnchor(anchor);
    setMenuOpen(true);
  };

  if (rename.state.mode === "edit") {
    return (
      <SidebarMenuItem>
        <div className="flex h-8 w-full items-center gap-2 rounded-md px-2">
          <MatterIcon className="size-4 shrink-0" matter={ws} />
          <InlineRenameInput
            aria-label={t("workspaces.create.matterName")}
            className="text-sm"
            maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
            onCommit={() => {
              detached(rename.commit(), "app-sidebar.commit");
            }}
            onValueChange={rename.setDraft}
            onCancel={rename.cancel}
            value={rename.state.draft}
          />
        </div>
      </SidebarMenuItem>
    );
  }

  return (
    <>
      <ContextMenuSurface
        onOpenContextMenu={handleMatterContextMenu}
        preserveNativeTargets={false}
        render={
          <SidebarMenuItem
            data-context-menu-target={ws.id}
            data-entity-id={ws.id}
            data-entity-kind="matter"
            className={cn(
              isDropTarget &&
                "before:bg-primary before:pointer-events-none before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:rounded-full",
              isEntityDropTarget &&
                "bg-primary/8 ring-primary rounded-md ring-2 ring-inset",
            )}
            ref={dropRef}
          />
        }
      >
        {hasExpandableContent ? (
          <Tooltip
            content={isExpanded ? t("common.showLess") : t("common.showMore")}
            render={
              <Button
                aria-controls={`matter-activity-${ws.id}`}
                aria-busy={(isExpanded && isOpening) || undefined}
                aria-expanded={isExpanded}
                aria-label={
                  isExpanded ? t("common.showLess") : t("common.showMore")
                }
                className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground absolute end-1 top-1 z-10 border-0 group-data-[collapsible=icon]:hidden before:hidden focus-visible:ring-1 focus-visible:ring-offset-0"
                onClick={onExpandedChange}
                size="icon-xs"
                type="button"
                variant="ghost"
              />
            }
          >
            <DirectionalIcon
              className={cn(
                "size-3.5 transition-transform duration-150",
                isExpanded && "rotate-90",
                ROW_END_ARRIVAL_CLASS,
              )}
              flip={!isExpanded}
              icon={ChevronRightIcon}
            />
          </Tooltip>
        ) : null}
        {!isCollapsed && (
          <MatterColorContextPicker
            className="absolute start-2 top-2 z-10 size-4"
            label={t("common.changeColor")}
            matter={ws}
          >
            <MatterIcon className="size-4 shrink-0" matter={ws} />
          </MatterColorContextPicker>
        )}
        <SidebarMenuButton
          asChild
          className={cn(
            "relative py-0 ps-8",
            matterRowInsetClass({
              actionsStayVisible: isPinned || navBadge !== undefined,
              hasExpandableContent,
            }),
          )}
          tooltip={[
            ws.name,
            ws.client?.displayName ?? t("workspaces.parties.personalLabel"),
            showMatterNumber ? ws.reference : null,
            ...runCounts.map((count) => count.label),
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          <Link data-active={isActive || undefined} {...navigationTarget}>
            {pinFlashSequence !== null && (
              <span
                aria-hidden
                className="bg-primary/12 animate-attention-flash-twice pointer-events-none absolute inset-0 opacity-0 motion-reduce:animate-none"
                key={pinFlashSequence}
                onAnimationEnd={() => {
                  acknowledgePinAttention(pinFlashSequence);
                }}
              />
            )}
            {/* Collapsed rail: the icon is the whole item, so it stays
                inside the link (left click navigates) and only right
                click opens the colour picker. It stands where the open
                row's icon does. */}
            {isCollapsed && (
              <MatterColorContextPicker
                className="absolute start-2 top-2 size-4"
                matter={ws}
                trigger="contextmenu"
              >
                <MatterIcon className="size-4 shrink-0" matter={ws} />
              </MatterColorContextPicker>
            )}
            {/* In the rail the faded name lies over the icon and must not take
                its clicks. */}
            <span className="relative flex min-w-0 flex-col group-data-[collapsible=icon]:pointer-events-none">
              <IdentityText className="whitespace-pre">{ws.name}</IdentityText>
              <span className="flex min-w-0 items-center gap-1.5">
                <Tooltip
                  content={formatFullTimestamp(ws.lastActivityAt)}
                  render={
                    <span className="text-muted-foreground text-3xs flex min-w-0 leading-tight" />
                  }
                >
                  <TruncatedText render={<BidiText />}>
                    {ws.client
                      ? ws.client.displayName
                      : t("workspaces.parties.personalLabel")}
                  </TruncatedText>
                  {relTime ? (
                    <span className="shrink-0 whitespace-pre">{` · ${relTime}`}</span>
                  ) : null}
                </Tooltip>
                <span className="ms-auto">
                  <MatterRunMarks runs={runs} />
                </span>
              </span>
            </span>
          </Link>
        </SidebarMenuButton>
        {isCollapsed ? (
          <MatterRunBadge runs={runs} workspaceId={ws.id} />
        ) : null}
        {navBadge !== undefined ? (
          <NavBadge
            className={cn(hasExpandableContent && "end-7")}
            digit={navBadge}
          />
        ) : (
          <div
            className={cn(
              "absolute top-1.5 flex items-center gap-0.5 opacity-0 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 group-data-[collapsible=icon]:hidden data-[pinned]:opacity-100 pointer-coarse:opacity-100",
              hasExpandableContent ? "end-7" : "end-1",
              ROW_END_ARRIVAL_CLASS,
            )}
            data-pinned={isPinned || undefined}
          >
            {/* An icon button names itself in its tooltip. Sized to the
                actions menu trigger beside it, so the two hover actions
                stay one scale. */}
            <Button
              aria-label={isPinned ? t("common.unpin") : t("common.pin")}
              className="size-5 sm:size-5"
              onClick={() => onTogglePin(ws.id)}
              size="icon-xs"
              variant="ghost"
            >
              {isPinned ? (
                <PinOffIcon className="size-3.5" />
              ) : (
                <PinIcon className="size-3.5" />
              )}
            </Button>
            <Menu
              onOpenChange={(open) => {
                setMenuOpen(open);
                if (!open) {
                  setCtxAnchor(null);
                }
              }}
              open={menuOpen}
            >
              <MenuTrigger
                onClick={(event) => setMatterReturnFocus(event.currentTarget)}
                aria-label={t("common.actions")}
                className="text-sidebar-foreground ring-sidebar-ring hover:bg-sidebar-accent flex size-5 items-center justify-center rounded-md outline-hidden data-popup-open:opacity-100"
                tooltip={t("common.actions")}
              >
                <EllipsisVerticalIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup
                align="start"
                anchor={ctxAnchor ?? undefined}
                finalFocus={() => matterReturnFocus}
                side="right"
                sideOffset={4}
              >
                <MatterMenuHeader
                  clientName={ws.client?.displayName ?? null}
                  color={ws.color}
                  id={ws.id}
                  name={ws.name}
                />
                <MenuSeparator />
                <MatterMenuItems {...callbacks} />
              </MenuPopup>
            </Menu>
          </div>
        )}
        {isExpanded && isOpening && unfoldedRoom > 0 ? (
          <div
            aria-hidden="true"
            data-slot="matter-rows-pending"
            style={{ height: unfoldedRoom }}
          />
        ) : null}
        {isExpanded ? (
          <div hidden={isOpening} id={`matter-activity-${ws.id}`} ref={setRows}>
            {pageLinks.length > 0 && (
              <SidebarMenuSub>
                {pageLinks.map(({ kind }) => {
                  switch (kind) {
                    case MATTER_PAGE_LINK_KINDS.lists:
                      return (
                        <SidebarMenuSubItem key={kind}>
                          <MatterActivityRow>
                            <Link
                              activeProps={{ "data-active": true }}
                              params={{ workspaceId: ws.id }}
                              to="/workspaces/$workspaceId/lists"
                            >
                              <ListChecksIcon className="text-muted-foreground size-3.5 shrink-0" />
                              <TruncatedText>
                                {t("folio.listsGroup")}
                              </TruncatedText>
                            </Link>
                          </MatterActivityRow>
                        </SidebarMenuSubItem>
                      );
                    case MATTER_PAGE_LINK_KINDS.timesheets:
                      return (
                        <SidebarMenuSubItem key={kind}>
                          <MatterActivityRow>
                            <Link
                              activeProps={{ "data-active": true }}
                              data-active={showsExpenses || undefined}
                              params={{ workspaceId: ws.id }}
                              to="/workspaces/$workspaceId/timesheets"
                            >
                              <Clock3Icon className="text-muted-foreground size-3.5 shrink-0" />
                              <TruncatedText>
                                {t("billing.timeAndExpenses")}
                              </TruncatedText>
                            </Link>
                          </MatterActivityRow>
                        </SidebarMenuSubItem>
                      );
                    case MATTER_PAGE_LINK_KINDS.invoices:
                      return (
                        <SidebarMenuSubItem key={kind}>
                          <MatterActivityRow>
                            <Link
                              activeProps={{ "data-active": true }}
                              params={{ workspaceId: ws.id }}
                              to="/workspaces/$workspaceId/invoices"
                            >
                              <FileTextIcon className="text-muted-foreground size-3.5 shrink-0" />
                              <TruncatedText>
                                {t("common.invoices")}
                              </TruncatedText>
                            </Link>
                          </MatterActivityRow>
                        </SidebarMenuSubItem>
                      );
                    default:
                      kind satisfies never;
                      return panic("Unsupported matter page link kind");
                  }
                })}
              </SidebarMenuSub>
            )}
            <MatterActivityList
              activeOrganizationId={activeOrganizationId}
              id={`matter-recent-${ws.id}`}
              userId={userId}
              workspaceId={ws.id}
            />
          </div>
        ) : null}
      </ContextMenuSurface>

      {dialogs}
    </>
  );
};

type MatterActivityListProps = {
  activeOrganizationId: string;
  id: string;
  userId: string;
  workspaceId: string;
};

export const MatterActivityList = ({
  activeOrganizationId,
  id,
  userId,
  workspaceId,
}: MatterActivityListProps) => {
  const t = useTranslations();
  const { label: unnamedTaskLabel } = useTaskDisplayName("");
  const navigate = routeApi.useNavigate();
  const queryClient = useQueryClient();
  const router = useRouter();
  const mounted = useHasMounted();
  const askToDelete = useEntityDeletionStore((state) => state.ask);
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isPending,
    refetch,
  } = useInfiniteQuery({
    ...workspaceActivityOptions({
      activeOrganizationId,
      key: { userId, workspaceId },
    }),
    enabled: mounted,
  });
  const activityItems = data?.pages.flatMap((page) => page.items) ?? [];
  const items = activityItems.filter(matterActivityItemVisible);

  const openEntity = async ({
    entityKind,
    id: entityId,
    title,
  }: (typeof items)[number] & { type: "entity" }) => {
    const destination = resolveEntityActivityDestination(entityKind);
    if (destination.type === "task") {
      useInspectorTabsStore
        .getState()
        .openTask({ taskId: entityId, workspaceId, label: title });
      return;
    }

    if (destination.type === "folder") {
      await navigateToWorkspaceFolder({
        folderId: entityId,
        navigate,
        router,
        queryClient,
        targetWorkspaceId: workspaceId,
      });
      return;
    }

    if (destination.type === "document") {
      await openEntityInInspector({
        documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
        entityId,
        label: title,
        workspaceId,
      });
      return;
    }

    await navigate({
      to: "/workspaces/$workspaceId/$viewId",
      params: { workspaceId, viewId: DEFAULT_WORKSPACE_VIEW_ID },
    });
  };

  // The matter row stays closed until this read settles.
  if (isPending) {
    return null;
  }

  if (isError) {
    return (
      <SidebarMenuSub className="border-0" id={id}>
        <SidebarMenuSubItem>
          <MatterActivityRow>
            {/* The sub-row styles this button through Slot; a plain Button
                adds no look of its own for the row's classes to fight. */}
            <Button
              onClick={() => {
                detached(refetch(), "app-sidebar.refetch");
              }}
              variant="plain"
            >
              {t("common.tryAgain")}
            </Button>
          </MatterActivityRow>
        </SidebarMenuSubItem>
      </SidebarMenuSub>
    );
  }

  // Nothing to disclose: render no list at all rather than an empty one, so the
  // matter row never opens onto a dead end. The row drops its disclosure toggle
  // on the same drained, item-free result. An empty page that still has a
  // continuation keeps the list mounted so its "show more" control stays
  // reachable.
  if (items.length === 0 && !hasNextPage) {
    return null;
  }

  return (
    <SidebarMenuSub className="border-0" id={id}>
      {items.map((item) => {
        const isTask = item.type === "entity" && item.entityKind === "task";
        const isUnnamedTask = isTask && item.title.trim() === "";
        const title =
          item.type === "thread" && isPlaceholderThreadTitle(item.title)
            ? t("chat.newChat")
            : item.title;
        const relativeTime = formatRelativeTime(item.activityAt);
        const content = (
          <>
            {item.type === "thread" ? (
              <MessageSquareIcon className="text-muted-foreground size-3.5 shrink-0" />
            ) : (
              <EntityKindIcon
                className="text-muted-foreground size-3.5 shrink-0"
                fileName={item.fileName}
                kind={item.entityKind}
                mimeType={item.mimeType}
                status={item.status}
                thumbnail={
                  item.fieldId
                    ? {
                        fieldId: item.fieldId,
                        hasThumbnail: item.hasThumbnail,
                        workspaceId,
                      }
                    : null
                }
              />
            )}
            {isUnnamedTask ? (
              <TaskName
                className="flex-1 text-start"
                name={item.title}
                numberOfLines={1}
              />
            ) : (
              <IdentityText className="min-w-0 flex-1 text-start">
                {title}
              </IdentityText>
            )}
            {relativeTime ? (
              <Tooltip
                content={formatFullTimestamp(item.activityAt)}
                render={
                  <span className="text-muted-foreground shrink-0 tabular-nums" />
                }
              >
                {relativeTime}
              </Tooltip>
            ) : null}
          </>
        );

        if (item.type === "entity") {
          return (
            <SidebarEntityRow
              updatedAt={item.activityAt}
              entityId={item.id}
              entityKind={item.entityKind}
              onDelete={(opener) =>
                askToDelete({
                  workspaceId,
                  entityIds: [item.id],
                  name: isUnnamedTask ? unnamedTaskLabel : item.title,
                  returnFocus: opener,
                })
              }
              key={`${item.type}-${item.id}`}
              name={title}
              renamePlaceholder={isTask ? unnamedTaskLabel : undefined}
              onOpen={() =>
                detached(openEntity(item), "app-sidebar.open-entity")
              }
              taskStatus={
                item.entityKind === "task" && isTaskStatus(item.status)
                  ? item.status
                  : null
              }
              workspaceId={workspaceId}
            >
              {content}
            </SidebarEntityRow>
          );
        }
        return (
          <SidebarMenuSubItem
            data-context-menu-target={item.id}
            key={`${item.type}-${item.id}`}
          >
            <MatterActivityRow>
              <Link
                activeProps={{ "data-active": true }}
                params={{ threadId: item.id, workspaceId }}
                to="/chat/workspaces/$workspaceId/$threadId"
              >
                {content}
              </Link>
            </MatterActivityRow>
          </SidebarMenuSubItem>
        );
      })}
      {hasNextPage ? (
        <SidebarMenuSubItem>
          <MatterActivityRow className="text-muted-foreground justify-start">
            <Button
              disabled={isFetchingNextPage}
              disabledReason={t("caseLaw.loadingMore")}
              onClick={() => {
                detached(fetchNextPage(), "app-sidebar.fetch-next-page");
              }}
              variant="plain"
            >
              {isFetchingNextPage ? t("common.loading") : t("common.showMore")}
            </Button>
          </MatterActivityRow>
        </SidebarMenuSubItem>
      ) : null}
    </SidebarMenuSub>
  );
};

const SidebarContextArea = ({
  canCreateWorkspace,
  onCreateWorkspace,
  children,
}: {
  canCreateWorkspace: boolean;
  onCreateWorkspace: (opener?: HTMLElement) => void;
  children?: React.ReactNode;
}) => {
  const t = useTranslations();

  return (
    <EntityActions
      actions={
        canCreateWorkspace
          ? [
              {
                label: t("common.newMatter"),
                icon: <PlusIcon />,
                onClick: () => onCreateWorkspace(undefined),
              },
            ]
          : []
      }
      label={t("common.newMatter")}
      render={<div className="flex min-h-0 flex-1 flex-col" />}
    >
      {children}
    </EntityActions>
  );
};

const routeApi = getRouteApi("/_protected");
