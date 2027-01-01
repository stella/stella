import { useSyncExternalStore } from "react";
import type { ReactElement } from "react";

import type { RouteComponent } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  ArrowLeftIcon,
  HelpCircleIcon,
  NewChatIcon,
  PanelLeftIcon,
  PanelRightIcon,
  XIcon,
} from "@stll/ui/icons";
import {
  resolveInspectorPaneWidth,
  shouldForceSidebarCollapsed,
  SIDE_RAIL_CONTAINER_CLASS,
  SIDE_RAIL_WIDTH,
} from "@stll/ui/inspector";
import { inspectorPaneWidthCss } from "@stll/ui/pane-width";
import { Skeleton } from "@stll/ui/skeleton";
import { StellaWordmark } from "@stll/ui/stella-wordmark";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";
import { useViewportWidth } from "@stll/ui/use-viewport-width";
import { cn } from "@stll/ui/utils";

import {
  countStoredInspectorTabs,
  isPersistedInspectorPaneOpen,
} from "@/components/inspector/inspector-storage-keys";
import type { InspectorStorageScope } from "@/components/inspector/inspector-storage-keys";
import { ProtectedPendingInspectorScopeContext } from "@/components/inspector/protected-pending-inspector-scope";
import type { RouteInspectorEntry } from "@/components/inspector/route-inspector-entry";
import { useIntlMounted } from "@/components/pending-text";
import {
  SIDEBAR_WIDTH_ICON_PX,
  SIDEBAR_WIDTH_PX,
} from "@/components/sidebar-sizing";
import {
  getWorkspacePrimaryNavItems,
  primaryNavLayout,
  SIDEBAR_BELL,
  SIDEBAR_GROUPS_CLASS,
} from "@/components/workspace-primary-nav";
import { usePublicShellInboxEntryEnabled } from "@/hooks/use-inbox-preview";
import type { TranslationKey } from "@/i18n/types";
import type { FrameHints } from "@/lib/account/presentation-prefs/preferences";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { isPublicLawEnabled } from "@/lib/public-law-launch";
import { rememberedTimeBillingAccess } from "@/lib/workspaces/time-billing-access-memory";

const neverChanges = () => () => undefined;

/**
 * The primary entries the real sidebar's first paint shows, from the same
 * list and the same inputs, so the nav keeps its length when the sidebar
 * replaces the frame. What the build decides (case law, Knowledge, the inbox
 * when the deployment ships it) is read as it is: the server and the client
 * read the same build, so even the server's paint has those entries. The
 * member's last time billing answer, which the sidebar also shows until the
 * server answers again, comes from the presentation cookie while the frame
 * does not know the member (the server's paint and its hydration read the
 * same cookie), and from the member's organization's answer once it does.
 * The inbox preview switch lives in browser storage only, so it is read once
 * the page can read it, never during hydration.
 */
const usePendingNavItems = (
  inspectorScope: InspectorStorageScope | undefined,
  timeBillingHint: boolean,
) => {
  const includeInbox = usePublicShellInboxEntryEnabled();
  const includeTimesheets = useSyncExternalStore(
    neverChanges,
    () =>
      inspectorScope === undefined
        ? timeBillingHint
        : rememberedTimeBillingAccess(inspectorScope.organizationId),
    () => timeBillingHint,
  );
  return getWorkspacePrimaryNavItems({
    includeInbox,
    includePublicLaw: isPublicLawEnabled(),
    includeTimesheets,
    publicKnowledge: isPublicKnowledgeEnabled(),
  });
};

// What never changes is one element each: the frame is part of every page's
// first load.

/** A name over a smaller line, where the sidebar is wide enough for text. */
const PENDING_LINES = (
  <div className="flex flex-1 flex-col gap-1">
    <Skeleton className="h-3 w-28" />
    <Skeleton className="h-2 w-20" />
  </div>
);

/** The head of the page, and of the pane: the name on it is still to come. */
const PENDING_HEAD = (
  <div className={cn("flex items-center border-b px-4", TOOLBAR_ROW_HEIGHT)}>
    <Skeleton className="h-4 w-40" />
  </div>
);

const STRIP_CELL_CLASS = cn(
  "flex w-full shrink-0 items-center justify-center border-b",
  TOOLBAR_ROW_HEIGHT,
);

/** The rows the presentation cookie keeps, a letter each. */
const keptRows = (
  rows: string,
  draw: (kind: string, key: string) => ReactElement,
) => Array.from(rows, (kind, row) => draw(kind, String(row)));

/**
 * The sidebar's matters as many, in as many groups and with as much room under
 * the unfolded one as they had, so the real ones are drawn over them.
 */
const pendingMatters = (
  { matterRoom, matterRows }: FrameHints,
  sidebarOpen: boolean,
) =>
  matterRows.match(/p+|r+/giu)?.map((group) => (
    <div className="flex flex-col gap-1 p-2" key={group}>
      <div className="-mb-1 flex h-8 items-center px-2">
        {sidebarOpen && <Skeleton className="h-3 w-20" />}
      </div>
      {keptRows(group, (kind, key) => (
        <div
          className="flex h-8 items-center gap-2 px-2"
          data-pending-place="matter"
          key={key}
          style={{ marginBottom: sidebarOpen && kind < "a" ? matterRoom : 0 }}
        >
          <Skeleton className="size-4 shrink-0 rounded-sm" />
          {sidebarOpen && PENDING_LINES}
        </div>
      ))}
    </div>
  ));

/** The inspector's strip: a row for each group's heading and each tab. It
 *  keeps the edge beside the page, as in the real dock. */
const pendingStrip = ({ paneStrip }: FrameHints) => (
  <div className={SIDE_RAIL_CONTAINER_CLASS}>
    <div className={STRIP_CELL_CLASS} data-pending-place="pane-toggle">
      <DirectionalIcon className="size-4" icon={PanelRightIcon} />
    </div>
    <div className="min-h-0 flex-1 overflow-hidden">
      {keptRows(paneStrip, (kind, key) => (
        <div
          className={cn(
            STRIP_CELL_CLASS,
            // A group keeps 4px above its heading and below its last tab.
            kind === "g" && "border-b-0 pt-1 not-first:mt-1",
          )}
          data-strip-row={kind}
          key={key}
        >
          <Skeleton className="size-5 rounded-sm" />
        </div>
      ))}
    </div>
    <div className={cn(STRIP_CELL_CLASS, "border-t border-b-0")}>
      <NewChatIcon className="size-4" />
    </div>
  </div>
);

const PENDING_PANE = <div className="min-w-0 flex-1">{PENDING_HEAD}</div>;

/** The inspector's dock until its code and tabs are there: the page load's
 *  first paint and the loaded frame both draw it, so nothing changes between. */
export const pendingDock = (hints: FrameHints, isOpen: boolean) => (
  <div className="bg-muted-subtle text-muted-foreground flex h-full w-full">
    {pendingStrip(hints)}
    {isOpen && PENDING_PANE}
  </div>
);

/**
 * A phone shows the pane over the page, so it is there first too: Back, the
 * file's mark and name and Close where the tab's header has them
 * (`InspectorTabHeaderPending`), and the line of the row below. With tabs to
 * choose from, the button for them stands between Back and the name.
 */
const pendingSheet = ({ paneStrip }: FrameHints) => (
  <div
    aria-hidden="true"
    className="bg-background fixed inset-0 z-10 md:hidden"
    data-slot="inspector-pending-sheet"
  >
    <div
      className={cn(
        "flex items-center gap-2 border-b ps-0.5 pe-4.75",
        TOOLBAR_ROW_HEIGHT,
      )}
    >
      <span className="grid size-11 shrink-0 place-items-center">
        <DirectionalIcon className="size-4" icon={ArrowLeftIcon} />
      </span>
      {/t.*t|g.*g/u.test(paneStrip) && (
        <Skeleton className="ms-1.25 me-1.75 size-4.5 shrink-0" />
      )}
      <Skeleton className="size-3.5 shrink-0" />
      <Skeleton className="h-4 w-32" />
      <XIcon className="ms-auto size-3.5" />
    </div>
    <div className={cn("border-b", TOOLBAR_ROW_HEIGHT)} />
  </div>
);

// Static, SSR-safe placeholder for the client-only `_protected` subtree.
// Chrome that needs no data renders for real (the logo, the primary nav
// icons, the rail toggles), so the frame is already the app; only what
// depends on data shimmers: pinned matters, the account card, the breadcrumb
// and the page body. Cookie preferences and the request locale already exist
// during SSR, so the pending frame uses the same geometry and nav labels. It
// also tracks the viewport and the saved inspector tabs, so it resizes with
// the frame it stands in for. `body` is the leaf route's own pending view
// (`useLeafPendingView`), so the page that loads replaces placeholders
// already sitting where its content will; a route without one gets the
// generic column.
export function ProtectedPendingSkeleton({
  body,
  content,
  inspectorOnEntry,
  inspectorScope,
}: {
  body?: RouteComponent | undefined;
  content?: ReactElement | undefined;
  /** What the leaf route's page does with the inspector when it mounts. */
  inspectorOnEntry?: RouteInspectorEntry | undefined;
  inspectorScope?: InspectorStorageScope;
}) {
  if (inspectorScope !== undefined) {
    return (
      <ProtectedPendingSkeletonContent
        body={body}
        content={content}
        inspectorOnEntry={inspectorOnEntry}
        inspectorScope={inspectorScope}
      />
    );
  }
  return (
    <ProtectedPendingInspectorScopeContext.Consumer>
      {(contextScope) => (
        <ProtectedPendingSkeletonContent
          body={body}
          content={content}
          inspectorOnEntry={inspectorOnEntry}
          inspectorScope={contextScope}
        />
      )}
    </ProtectedPendingInspectorScopeContext.Consumer>
  );
}

function PendingPageBody({ body: Body }: { body: RouteComponent | undefined }) {
  if (Body === undefined) {
    return (
      <div
        aria-hidden="true"
        className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 p-6"
      >
        <Skeleton className="h-7 w-1/3" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    );
  }
  // Inert: the page's own pending tree may hold its real links and headings,
  // and nothing in a placeholder frame takes focus or a click.
  return (
    <div aria-hidden="true" className="flex min-h-0 flex-1 flex-col" inert>
      <Body />
    </div>
  );
}

const NavItemLabel = ({ labelKey }: { labelKey: TranslationKey }) => {
  const t = useTranslations();
  return t(labelKey);
};

function NavItemText({
  intlMounted,
  labelKey,
  sidebarOpen,
}: {
  intlMounted: boolean;
  labelKey: TranslationKey;
  sidebarOpen: boolean;
}) {
  if (!intlMounted) {
    // Painted before the app's intl (the server's cold-load frame): the
    // label's line, its text arriving with intl.
    return sidebarOpen ? <Skeleton className="h-3 w-20" /> : null;
  }
  if (sidebarOpen) {
    return (
      <TruncatedTextFace>
        <NavItemLabel labelKey={labelKey} />
      </TruncatedTextFace>
    );
  }
  return (
    <span className="sr-only">
      <NavItemLabel labelKey={labelKey} />
    </span>
  );
}

function ProtectedPendingSkeletonContent({
  body,
  content,
  inspectorOnEntry,
  inspectorScope,
}: {
  body: RouteComponent | undefined;
  content: ReactElement | undefined;
  inspectorOnEntry: RouteInspectorEntry | undefined;
  inspectorScope: InspectorStorageScope | undefined;
}) {
  const intlMounted = useIntlMounted();
  const { prefs } = usePresentationPrefs();
  const navItems = usePendingNavItems(inspectorScope, prefs.timeBillingHint);
  const viewportWidth = useViewportWidth();
  // A page that opens its own tab on entry has the pane open once it is
  // there, which the server's paint knows from the address alone. Otherwise
  // the restore policy the authenticated frame applies, on the stored tabs:
  // the member's tab registry loads with that frame, and the store writes
  // only tabs it would restore. Until the member is known (the server's paint
  // and its hydration) the presentation cookie says how the pane last stood.
  const paneRequested =
    inspectorOnEntry === "opens-page-tab" ||
    (inspectorScope === undefined
      ? prefs.paneOpen
      : isPersistedInspectorPaneOpen(inspectorScope, countStoredInspectorTabs));
  // A window too narrow for both folds the sidebar beside an open pane; until
  // its width is known, the cookie says whether it last did.
  const sidebarOpen =
    prefs.sidebarOpen &&
    !(viewportWidth > 0
      ? shouldForceSidebarCollapsed({
          expandedSidebarWidth: SIDEBAR_WIDTH_PX,
          inspectorPaneOpen: paneRequested,
          viewportWidth,
        })
      : prefs.sideRail);
  const { groups, hasBell } = primaryNavLayout(navItems);
  const BellIcon = SIDEBAR_BELL.icon;
  const paneSize = {
    desiredWidth: prefs.inspectorWidth,
    sidebarWidth: sidebarOpen ? SIDEBAR_WIDTH_PX : SIDEBAR_WIDTH_ICON_PX,
  };
  // Before the viewport is known (the server's paint and its hydration) the
  // pane takes the same clamp in CSS, so it is the measured width at once.
  const paneWidth = (() => {
    if (!paneRequested) {
      return undefined;
    }
    return viewportWidth > 0
      ? resolveInspectorPaneWidth({ ...paneSize, viewportWidth })
      : inspectorPaneWidthCss(paneSize);
  })();
  // Around a page that is not there yet the chrome says nothing.
  const decoration = content === undefined ? "true" : undefined;
  return (
    <div className="bg-background flex h-full min-h-dvh">
      {/* Sidebar column: AppSidebar's 16rem width, logo header, primary nav,
          pinned matters, help, account. */}
      <div
        aria-hidden={decoration}
        className="bg-sidebar hidden shrink-0 flex-col overflow-hidden border-e md:flex"
        data-slot="pending-sidebar"
        data-state={sidebarOpen ? "expanded" : "collapsed"}
        style={{
          width: sidebarOpen ? SIDEBAR_WIDTH_PX : SIDEBAR_WIDTH_ICON_PX,
        }}
      >
        <div
          className={cn(
            "relative flex shrink-0 items-center border-b ps-3.5",
            TOOLBAR_ROW_HEIGHT,
          )}
        >
          {sidebarOpen ? <StellaWordmark className="h-5 w-auto" /> : null}
          <span
            className="text-muted-foreground absolute inset-y-0 end-1.75 grid w-8 place-items-center"
            data-pending-place="toggle"
          >
            <PanelLeftIcon className="size-4" />
          </span>
        </div>
        <div className={cn("p-2", SIDEBAR_GROUPS_CLASS)}>
          {groups.map(({ id, rows }) => (
            <div className="flex flex-col gap-1" key={id}>
              {rows.map((item) => {
                const text = (
                  <NavItemText
                    intlMounted={intlMounted}
                    labelKey={item.labelKey}
                    sidebarOpen={sidebarOpen}
                  />
                );
                return (
                  <div
                    className={cn(
                      "flex h-8 items-center gap-2 rounded-md px-2 text-sm",
                      item.id === "chat" &&
                        "bg-background inset-ring-sidebar-border inset-ring",
                    )}
                    data-nav-item={item.id}
                    key={item.id}
                  >
                    <item.icon className="size-4 shrink-0" />
                    {text}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {/* The 8px the sidebar's content keeps on both sides of its line. */}
        <div
          className="bg-sidebar-border my-2 h-px shrink-0"
          data-pending-place="separator"
        />
        {pendingMatters(prefs, sidebarOpen)}
        <div className="flex-1" />
        <div className="flex flex-col gap-1 p-2" data-pending-place="foot">
          {hasBell && (
            <div className="flex h-7 items-center gap-2 px-2 text-xs">
              <BellIcon className="size-4 shrink-0" />
              <NavItemText
                intlMounted={intlMounted}
                labelKey={SIDEBAR_BELL.labelKey}
                sidebarOpen={sidebarOpen}
              />
            </div>
          )}
          <div className="flex h-7 items-center gap-2 px-2">
            <HelpCircleIcon className="size-4 shrink-0" />
            {sidebarOpen && <Skeleton className="h-3 w-24" />}
          </div>
          <div className="flex h-10 items-center gap-2 ps-0.5">
            <Skeleton className="size-7 shrink-0 rounded-full" />
            {sidebarOpen && PENDING_LINES}
          </div>
        </div>
      </div>

      {/* Main content column: header bar (breadcrumb) + page body. */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div aria-hidden={decoration} className="shrink-0">
          {PENDING_HEAD}
        </div>
        <main
          className="flex min-h-0 flex-1 flex-col"
          data-slot={content === undefined ? "pending-main" : undefined}
        >
          {content ?? <PendingPageBody body={body} />}
        </main>
      </div>

      {/* Reserve the member's pane while its code and tabs load. */}
      <div
        aria-hidden={decoration}
        className={cn("hidden shrink-0 md:flex", SIDE_RAIL_WIDTH)}
        data-slot="inspector-pending-dock"
        style={paneWidth === undefined ? undefined : { width: paneWidth }}
      >
        {pendingDock(prefs, paneRequested)}
      </div>
      {paneRequested && content === undefined && pendingSheet(prefs)}
    </div>
  );
}
