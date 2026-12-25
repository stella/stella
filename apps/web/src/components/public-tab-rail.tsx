import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import { PanelRightIcon } from "@stll/ui/icons";
import { InspectorRailIconButton } from "@stll/ui/inspector";
import { WorkspaceEndRail } from "@stll/ui/workspace-shell";
import type { WorkspaceEndRailChatAction } from "@stll/ui/workspace-shell";

import Tooltip from "@/components/tooltip";

type PublicTabRailProps = {
  chatAction: WorkspaceEndRailChatAction;
  /** The tabs the dock draws, if it has any of its own to draw. */
  children?: ReactNode;
  minimized: boolean;
  onToggle: () => void;
};

/**
 * The rail every public dock with tabs stands on: one definition, so the toggle
 * reads and behaves the same whether the pane behind it is the workspace
 * inspector, the registry views, or still loading.
 */
export const PublicTabRail = ({
  chatAction,
  children,
  minimized,
  onToggle,
}: PublicTabRailProps) => {
  const t = useTranslations();
  const toggleLabel = minimized
    ? t("inspector.showPane")
    : t("inspector.hidePane");

  return (
    <WorkspaceEndRail
      chatAction={chatAction}
      className="h-full"
      label={t("inspector.title")}
      topAction={
        <Tooltip
          content={toggleLabel}
          render={
            <InspectorRailIconButton
              aria-label={toggleLabel}
              onClick={onToggle}
            />
          }
        >
          <DirectionalIcon className="size-4" icon={PanelRightIcon} />
        </Tooltip>
      }
    >
      {children}
    </WorkspaceEndRail>
  );
};
