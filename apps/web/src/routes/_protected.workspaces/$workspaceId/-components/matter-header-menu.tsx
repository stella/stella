import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { InfoIcon, MoreHorizontalIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import {
  MatterMenuItems,
  useMatterActions,
} from "@/components/workspaces/matter-context-menu";
import type { MatterTarget } from "@/components/workspaces/matter-context-menu";
import { detached } from "@/lib/detached";
import { MatterBillingMenuItems } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/matter-billing-menu-items";
import { SavedDraftsMenuItem } from "@/routes/_protected.workspaces/$workspaceId/-components/saved-drafts-menu-item";

type MatterHeaderMenuProps = {
  matter: MatterTarget;
  /** The panel holding the matter's facts, where its name is edited too. */
  onOpenInfo: () => void;
};

/** What can be done with the open matter, behind one "…" in the top bar. */
export const MatterHeaderMenu = ({
  matter,
  onOpenInfo,
}: MatterHeaderMenuProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const { callbacks, dialogs } = useMatterActions(matter, {
    onDeleted: () => {
      detached(
        navigate({ to: "/workspaces" }),
        "matter-header-menu.leave-deleted-matter",
      );
    },
    onRename: onOpenInfo,
  });
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <ToolbarIconAction
              density="header"
              icon={<MoreHorizontalIcon className="size-4" />}
              label={t("workspaces.matterActions")}
            />
          }
        />
        <MenuPopup align="end">
          <MatterBillingMenuItems />
          <MenuItem onClick={onOpenInfo}>
            <InfoIcon />
            {t("workspaces.matterInfo")}
          </MenuItem>
          <MenuSeparator />
          <MatterMenuItems {...callbacks} />
          <SavedDraftsMenuItem workspaceId={matter.id} />
        </MenuPopup>
      </Menu>
      {dialogs}
    </>
  );
};
