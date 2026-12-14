import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ListItemStatus } from "@stll/ui/list";
import type { StatusTone } from "@stll/ui/list";
import { TruncatedText } from "@stll/ui/truncated-text";

import { AccountAvatar } from "../mainview/AccountAvatar";
import { DesktopAppearanceMenuButton } from "./DesktopAppearanceMenu";

/** What the footer shows of the linked account: a name, a picture and one
 *  status word. Settings and Transcribe each say it from what they read. */
export type SidebarAccount = {
  /** `null` names the app instead: nothing is linked. */
  name: string | null;
  avatar: string | null;
  /** `null` while there is nothing to say yet. */
  status: { tone: StatusTone; label: string } | null;
};

/**
 * The sidebar's foot in every desktop window that has one: who this computer
 * is linked as (opening where the account is managed) and the appearance.
 * The status is one word with its dot, so it reads whole in the narrowest
 * sidebar; the host is on General.
 */
export const DesktopSidebarFooter = ({
  account,
  onOpenAccount,
}: {
  account: SidebarAccount;
  onOpenAccount: () => void;
}) => {
  const t = useTranslations("settings");
  const [appearanceError, setAppearanceError] = useState<string | null>(null);
  const name = account.name ?? t("stellaDesktop");
  return (
    <div
      className="border-sidebar-border flex shrink-0 flex-col gap-0.5 border-t pt-2"
      data-slot="sidebar-footer"
    >
      <Button
        className="h-auto w-full min-w-0 justify-start gap-2 px-2 py-1.5 text-start font-normal sm:h-auto"
        data-sidebar-account=""
        onClick={onOpenAccount}
        variant="ghost"
      >
        <AccountAvatar avatar={account.avatar} name={account.name} size="sm" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <TruncatedText className="block text-xs font-semibold">
            {name}
          </TruncatedText>
          {account.status === null ? null : (
            // The status word is never cut: a long one wraps under its dot.
            <ListItemStatus
              className="items-start text-xs text-pretty whitespace-normal [&>span:first-child]:mt-1.5"
              data-slot="sidebar-account-status"
              tone={account.status.tone}
            >
              <span className="min-w-0">{account.status.label}</span>
            </ListItemStatus>
          )}
        </span>
      </Button>
      <DesktopAppearanceMenuButton onError={setAppearanceError} />
      {appearanceError === null ? null : (
        <p className="text-destructive-foreground px-2 text-xs" role="alert">
          {appearanceError}
        </p>
      )}
    </div>
  );
};
