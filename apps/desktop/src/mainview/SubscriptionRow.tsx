import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { LogOutIcon } from "@stll/ui/icons";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import { ListItemMedia } from "@stll/ui/list";
import { SettingsRow } from "@stll/ui/settings";

import type { InstallLine } from "./HarnessInstallLine";
import { SignedInLine } from "./SignedInLine";

type SubscriptionRowProps = {
  title: string;
  icon: React.ReactNode;
  target?: string;
  description: React.ReactNode;
  install: InstallLine;
  disabled?: boolean;
  footer?: React.JSX.Element | null;
  children?: React.ReactNode;
  signedIn?: boolean;
  onSignOut?: (() => void) | undefined;
  onManageUsage?: (() => void) | undefined;
};

/** Installation and sign-in can progress independently, including while a
 * previous CLI version is still in use. Keep both actions reachable. */
export const SubscriptionRow = ({
  title,
  icon,
  target,
  description,
  install,
  disabled,
  footer,
  children,
  signedIn,
  onSignOut,
  onManageUsage,
}: SubscriptionRowProps) => {
  const t = useTranslations("agentSubscriptions");
  const actions: EntityAction[] = [];
  if (onManageUsage) {
    actions.push({
      label: t("manageUsage"),
      icon: <LeavesAppMark />,
      onClick: onManageUsage,
    });
  }
  if (onSignOut) {
    actions.push({
      label: t("signOut"),
      icon: <LogOutIcon />,
      onClick: onSignOut,
      separatorBefore: actions.length > 0,
    });
  }
  return (
    <SettingsRow
      disabled={disabled}
      target={target}
      media={<ListItemMedia>{icon}</ListItemMedia>}
      title={
        install?.detail ? (
          <span className="[&_[data-slot=dotted-detail]]:text-inherit">
            <DottedDetail title={title} detail={install.detail}>
              {title}
            </DottedDetail>
          </span>
        ) : (
          title
        )
      }
      description={
        install?.message !== undefined && !install.separate ? (
          <span className="flex flex-col">
            {description}
            <span>{install.message}</span>
          </span>
        ) : (
          description
        )
      }
      footer={
        // Keep the sign-in form mounted as an installation starts or ends.
        install?.separate || footer ? (
          <div className="flex flex-col gap-3">
            {install?.separate ? (
              <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-2 text-xs">
                {install.message}
                {install.action}
              </div>
            ) : null}
            {footer}
          </div>
        ) : null
      }
    >
      {install?.separate ? null : install?.action}
      {actions.length > 0 ? (
        <EntityActions label={t("actions", { name: title })} actions={actions}>
          <EntityActionsButton size="sm" />
        </EntityActions>
      ) : null}
      {signedIn ? <SignedInLine /> : children}
    </SettingsRow>
  );
};
