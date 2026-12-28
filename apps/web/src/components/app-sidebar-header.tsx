import { useTranslations } from "use-intl";

import { cn } from "@stll/ui/utils";

import { useSidebarLayout } from "@/components/sidebar";
import { SidebarHeaderToggle } from "@/components/sidebar-header-toggle";
import { StellaWordmark } from "@/components/stella-wordmark";

/** The sidebar's header for members, guests and the loading view. The name
 *  leads, its symbol on the axis of the icons below. The toggle keeps to the
 *  sidebar's far edge and rides along with it: in the rail that edge puts it on
 *  the same axis. */
export const AppSidebarHeader = () => {
  const t = useTranslations();
  const isRail = useSidebarLayout() === "rail";
  return (
    <div
      className="relative flex h-12 shrink-0 items-center overflow-hidden border-b ps-3.5"
      data-sidebar="header"
      data-slot="sidebar-header"
    >
      <div
        className={cn(
          "shrink-0 transition-opacity",
          isRail ? "opacity-0 duration-100" : "delay-75 duration-150",
        )}
      >
        <StellaWordmark className="h-5 w-auto" />
      </div>
      {/* With the sidebar's 1px border, the 8px the icons keep at their start. */}
      <div className="absolute inset-y-0 end-1.75 flex items-center">
        <SidebarHeaderToggle
          label={isRail ? t("inspector.showPane") : t("inspector.hidePane")}
        />
      </div>
    </div>
  );
};
