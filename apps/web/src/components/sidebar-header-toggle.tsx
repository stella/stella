import { useHasMounted } from "@stll/ui/effects";
import { PanelLeftIcon } from "@stll/ui/icons";
import { InspectorRailIconButton } from "@stll/ui/inspector";

import { useSidebar } from "@/components/sidebar";
import Tooltip from "@/components/tooltip";

export const SidebarHeaderToggle = ({ label }: { label: string }) => {
  const { toggleSidebar } = useSidebar();
  const mounted = useHasMounted();
  return (
    <Tooltip
      content={label}
      render={
        <InspectorRailIconButton
          aria-label={label}
          data-sidebar="trigger"
          disabled={!mounted}
          onClick={toggleSidebar}
        />
      }
    >
      <PanelLeftIcon className="size-4" />
    </Tooltip>
  );
};
