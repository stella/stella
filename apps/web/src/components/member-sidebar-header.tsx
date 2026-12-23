import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { cn } from "@stll/ui/utils";

import { useSidebar } from "@/components/sidebar";
import { SidebarHeaderToggle } from "@/components/sidebar-header-toggle";
import { StellaWordmark } from "@/components/stella-wordmark";

type MemberSidebarHeaderProps = {
  /** The inbox bell, or its face while it loads; null without an inbox. */
  bell: ReactNode;
  children: ReactNode;
  isCollapsed: boolean;
};

/** The member sidebar's header, in the sidebar and in its loading view. */
export const MemberSidebarHeader = ({
  bell,
  children,
  isCollapsed,
}: MemberSidebarHeaderProps) => {
  const t = useTranslations();
  const { isMobile } = useSidebar();
  return (
    <div
      className={cn(
        "flex h-12 shrink-0 items-center border-b",
        isCollapsed ? "justify-center" : "ps-3 pe-2",
      )}
      data-sidebar="header"
      data-slot="sidebar-header"
    >
      {!isCollapsed && <StellaWordmark className="me-auto h-5 w-auto" />}
      {children}
      {!isMobile && !isCollapsed && bell !== null && (
        <div className="flex h-11 items-center">{bell}</div>
      )}
      <SidebarHeaderToggle
        label={isCollapsed ? t("inspector.showPane") : t("inspector.hidePane")}
      />
    </div>
  );
};
