import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/components/button";
import { StellaMark } from "@stll/ui/components/stella-mark";
import { EllipsisIcon, LogOutIcon, RefreshCcwIcon } from "@stll/ui/icons";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import {
  Menu,
  MenuItem,
  MenuLinkItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";

import { env } from "@/env";

/**
 * The pane's top bar: the stella mark, and a menu for what people rarely need.
 */
export const AppHeader = ({
  onRefresh,
  onSignOut,
}: {
  onRefresh: () => void;
  onSignOut: () => void;
}) => {
  const t = useTranslations("outlook");

  return (
    <header className="bg-sidebar sticky top-0 z-10 flex h-11 items-center justify-between border-b ps-4 pe-2">
      <StellaMark aria-label="stella" className="text-foreground size-4.5" />
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-label={t("moreActions")}
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuLinkItem href={env.webOrigin} rel="noreferrer" target="_blank">
            <LeavesAppMark />
            {t("openStella")}
          </MenuLinkItem>
          <MenuItem onClick={onRefresh}>
            <RefreshCcwIcon />
            {t("refresh")}
          </MenuItem>
          <MenuItem onClick={onSignOut}>
            <LogOutIcon />
            {t("signOut")}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </header>
  );
};
