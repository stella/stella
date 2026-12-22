import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { ButtonFace } from "@stll/ui/control-face";
import { BellIcon, CircleHelpIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";

import {
  appSidebarSurfaceProps,
  UNTINTED_APP_SIDEBAR_SURFACE,
} from "@/components/app-sidebar-surface";
import { MemberSidebarHeader } from "@/components/member-sidebar-header";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebarLayout,
} from "@/components/sidebar";
import {
  getWorkspacePrimaryNavItems,
  layoutMemberSidebar,
} from "@/components/workspace-primary-nav";
import { usePublicShellInboxEntryEnabled } from "@/hooks/use-inbox-preview";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { isPublicLawEnabled } from "@/lib/public-law-launch";

/**
 * `AppSidebar` on a public page before the member's session or the sidebar's
 * code has arrived. The entries come from the list and layout the sidebar
 * itself draws, in the same sidebar parts, so each one is already where it
 * stays. Routes work as links; what needs the member waits as a face.
 */
export const MemberSidebarLoading = () => {
  const t = useTranslations();
  const { prefs } = usePresentationPrefs();
  const isCollapsed = useSidebarLayout() === "rail";
  const items = getWorkspacePrimaryNavItems({
    includeInbox: usePublicShellInboxEntryEnabled(),
    includePublicLaw: isPublicLawEnabled(),
    // The app sidebar never lists the public tools catalogue.
    includePublicTools: false,
    includeTimesheets: prefs.timeBillingHint,
    publicKnowledge: isPublicKnowledgeEnabled(),
  });
  const { headerSearch, rows } = layoutMemberSidebar(items, isCollapsed);
  const showBell = items.some(({ id }) => id === "inbox");
  const bell = (
    <ButtonFace size="icon-sm" variant="ghost">
      <BellIcon className="size-4" />
    </ButtonFace>
  );

  return (
    <Sidebar
      {...appSidebarSurfaceProps(UNTINTED_APP_SIDEBAR_SURFACE)}
      collapsible="icon"
      data-audience="member-loading"
    >
      <MemberSidebarHeader
        bell={showBell ? bell : null}
        isCollapsed={isCollapsed}
      >
        {headerSearch && (
          <ButtonFace size="icon" variant="ghost">
            <headerSearch.icon className="size-4" />
          </ButtonFace>
        )}
      </MemberSidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            {isCollapsed && showBell && (
              <SidebarMenuItem className="grid size-8 place-items-center">
                {bell}
              </SidebarMenuItem>
            )}
            {rows.map((item) => {
              const Icon = item.icon;
              const label = t(item.labelKey);
              if (item.kind === "action") {
                return (
                  <SidebarMenuItem key={item.id}>
                    <SidebarMenuButton aria-label={label} disabled>
                      <Icon />
                      <span>{label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              }
              if (item.id === "chat") {
                return (
                  <SidebarMenuItem key={item.id}>
                    <ButtonFace
                      size={item.button.size}
                      variant={item.button.variant}
                    >
                      <Icon className="size-4" />
                      {!isCollapsed && <span>{label}</span>}
                    </ButtonFace>
                  </SidebarMenuItem>
                );
              }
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
            })}
          </SidebarMenu>
        </SidebarGroup>
        <SidebarSeparator />
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              aria-label={t("guides.help.buttonLabel")}
              disabled
              size="sm"
            >
              <CircleHelpIcon className="size-4" />
              <span>{t("guides.help.buttonLabel")}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <div className="flex h-12 items-center gap-2">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              {!isCollapsed && <Skeleton className="h-3 w-24" />}
            </div>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
};
