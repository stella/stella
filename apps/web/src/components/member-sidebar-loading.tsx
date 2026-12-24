import type { ComponentType } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { CircleHelpIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { AppSidebarHeader } from "@/components/app-sidebar-header";
import {
  appSidebarSurfaceProps,
  UNTINTED_APP_SIDEBAR_SURFACE,
} from "@/components/app-sidebar-surface";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  sidebarIdentityTriggerClassName,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
  useSidebarLayout,
} from "@/components/sidebar";
import {
  getWorkspacePrimaryNavItems,
  memberSidebarLayout,
  SIDEBAR_BELL,
  SIDEBAR_GROUPS_CLASS,
} from "@/components/workspace-primary-nav";
import { usePublicShellInboxEntryEnabled } from "@/hooks/use-inbox-preview";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { isPublicLawEnabled } from "@/lib/public-law-launch";

type WaitingRowProps = {
  icon: ComponentType<{ className?: string }>;
  label: string;
  size?: "default" | "sm";
};

/** An entry that needs the member: in its place and its colours, not yet a
 *  control. */
const WaitingRow = ({ icon: Icon, label, size }: WaitingRowProps) => (
  <SidebarMenuButton asChild className="pointer-events-none" size={size}>
    <div>
      <Icon />
      <span>{label}</span>
    </div>
  </SidebarMenuButton>
);

/**
 * `AppSidebar` on a public page before the member's session or the sidebar's
 * code has arrived. The entries come from the list and layout the sidebar
 * itself draws, in the same sidebar parts, so each one is already where it
 * stays. Routes work as links; what needs the member waits as a face.
 */
export const MemberSidebarLoading = () => {
  const t = useTranslations();
  const { prefs } = usePresentationPrefs();
  const layout = useSidebarLayout();
  const isCollapsed = layout === "rail";
  const { isMobile } = useSidebar();
  const items = getWorkspacePrimaryNavItems({
    includeInbox: usePublicShellInboxEntryEnabled(),
    includePublicLaw: isPublicLawEnabled(),
    // The app sidebar never lists the public tools catalogue.
    includePublicTools: false,
    includeTimesheets: prefs.timeBillingHint,
    publicKnowledge: isPublicKnowledgeEnabled(),
  });
  const { groups, hasBell } = memberSidebarLayout(items);

  return (
    <Sidebar
      {...appSidebarSurfaceProps(UNTINTED_APP_SIDEBAR_SURFACE)}
      collapsible="icon"
      data-audience="member-loading"
    >
      <AppSidebarHeader />
      <SidebarContent>
        <SidebarGroup className={SIDEBAR_GROUPS_CLASS}>
          {groups.map(({ id, rows }) => (
            <SidebarMenu key={id}>
              {rows.map((item) => {
                const Icon = item.icon;
                const label = t(item.labelKey);
                if (item.kind !== "route") {
                  return (
                    <SidebarMenuItem key={item.id}>
                      <WaitingRow icon={Icon} label={label} />
                    </SidebarMenuItem>
                  );
                }
                return (
                  <SidebarMenuItem key={item.id}>
                    <SidebarMenuButton
                      asChild
                      tooltip={label}
                      variant={item.id === "chat" ? "outline" : "default"}
                    >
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
              })}
            </SidebarMenu>
          ))}
        </SidebarGroup>
        <SidebarSeparator />
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {/* On compact layouts the page's own bar carries the bell. */}
          {hasBell && !isMobile && (
            <SidebarMenuItem>
              <WaitingRow
                icon={SIDEBAR_BELL.icon}
                label={t(SIDEBAR_BELL.labelKey)}
                size="sm"
              />
            </SidebarMenuItem>
          )}
          <SidebarMenuItem>
            <WaitingRow
              icon={CircleHelpIcon}
              label={t("guides.help.buttonLabel")}
              size="sm"
            />
          </SidebarMenuItem>
          <SidebarMenuItem>
            <div className={cn(sidebarIdentityTriggerClassName(layout))}>
              <Skeleton className="size-7 shrink-0 rounded-full" />
              {!isCollapsed && <Skeleton className="h-3 w-24" />}
            </div>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
};
