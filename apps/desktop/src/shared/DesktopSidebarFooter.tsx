import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ListItemStatus } from "@stll/ui/list";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  ACCOUNT_STATUS,
  accountStatusTone,
} from "../mainview/account-presentation";
import { AccountAvatar } from "../mainview/AccountAvatar";

/** Side by side with the content footer, including its top border. */
export const DESKTOP_FOOTER_HEIGHT = "min-h-15";

export type SidebarAccount = {
  /** `null` names the app instead: nothing is linked. */
  name: string | null;
  avatar: string | null;
  status: keyof typeof ACCOUNT_STATUS;
};

/** Healthy accounts keep their state in the accessible name. An action
 * opens the account page when the connection needs attention. */
export const DesktopSidebarFooter = ({
  account,
  className,
  onOpenAccount,
}: {
  account: SidebarAccount;
  className?: string;
  onOpenAccount: () => void;
}) => {
  const t = useTranslations("settings");
  const signIn = useTranslations("agentSubscriptions");
  const { status, statusKey } = ACCOUNT_STATUS[account.status];
  const tone = accountStatusTone(status);
  const healthy = status === "linked";
  let action = signIn("signIn");
  if (status === "attention") {
    action = t("reconnect");
  }
  if (status === "unavailable") {
    action = t("pages.general");
  }
  const name = account.name ?? t("stellaDesktop");
  return (
    <div
      className={cn(
        DESKTOP_FOOTER_HEIGHT,
        "flex shrink-0 flex-col justify-center border-t px-2.5",
        className,
      )}
      data-slot="sidebar-footer"
    >
      <Button
        className="h-auto w-full min-w-0 justify-start gap-2 px-2 py-0.5 text-start font-normal sm:h-auto"
        data-sidebar-account=""
        onClick={onOpenAccount}
        variant="ghost"
      >
        {account.name === null ? null : (
          <AccountAvatar
            avatar={account.avatar}
            name={account.name}
            size="sm"
          />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <TruncatedText className="block text-xs font-semibold">
            {name}
          </TruncatedText>
          {healthy ? (
            <span className="sr-only" data-slot="sidebar-account-status">
              {t(statusKey)}
            </span>
          ) : null}
          {tone && !healthy ? (
            <ListItemStatus
              className="items-start text-xs leading-4 text-pretty whitespace-normal [&>span:first-child]:mt-1.5"
              data-slot="sidebar-account-status"
              tone={tone}
            >
              <span className="min-w-0">
                {t(statusKey)} · {action}
              </span>
            </ListItemStatus>
          ) : null}
        </span>
      </Button>
    </div>
  );
};
