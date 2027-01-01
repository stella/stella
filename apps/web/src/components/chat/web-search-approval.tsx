import { type ReactNode, useRef, useState } from "react";

import { Link } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ChatStandingPermission } from "@stll/api-contract/chat-agent-permissions";
import { Button, buttonVariants } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { CogIcon, GlobeIcon } from "@stll/ui/icons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import {
  useApprovalBlockReason,
  useChatApproval,
} from "@/components/chat/chat-approval-context";
import { CHAT_LOCAL_HARNESS_NAMES } from "@/components/chat/chat-run-target-menu.logic";
import type { ApprovalToolName } from "@/components/chat/chat-ui-tools-types";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { useStoreStandingPermission } from "@/features/chat/chat-agent-permissions";
import { useStandingPermissions } from "@/features/chat/standing-permissions";
import { showsStandingPermissions } from "@/features/chat/standing-permissions.logic";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";

const PermissionLink = () => {
  const t = useTranslations();
  // Settings shows no such list while nothing is allowed.
  const list = useStandingPermissions({
    read: usePermissions({ chat: ["create"] }),
  });
  if (!showsStandingPermissions(list)) {
    return null;
  }
  const label = t("settings.connections.browserSiteAllowed");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/settings/account/connections"
            hash="settings.connections.browserSiteAllowed"
            className={cn(
              "ms-auto",
              buttonVariants({ size: "icon-sm", variant: "ghost" }),
            )}
            aria-label={label}
            target="_blank"
            rel="noopener"
          />
        }
      >
        <CogIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
};

export const WebSearchApproval = ({
  children,
  reason,
  id,
  name,
  permission,
  permissionSaved,
  onUnconfirmed,
  forRun,
  query,
  once,
  askedId,
  titleId,
}: {
  children: ReactNode;
  reason: string | null;
  id: string;
  name: ApprovalToolName;
  permission: ChatStandingPermission | null;
  permissionSaved: boolean;
  onUnconfirmed: (id: string) => void;
  forRun: boolean;
  query: string;
  once: boolean;
  /** The ids for the title and the query, which name the card. */
  askedId: string;
  titleId: string;
}) => {
  const t = useTranslations();
  const { handleApprove, handleApproveForRun, handleDeny } = useChatApproval();
  const store = useStoreStandingPermission();
  const [posting, setPosting] = useState(false);
  const [failed, setFailed] = useState(false);
  const blockReason = useApprovalBlockReason(name);
  const allowReason = posting ? t("common.loading") : blockReason;
  const busy = useRef(false);
  const saveAndAnswer = async (grant: ChatStandingPermission) => {
    const saved = await store(grant);
    if (!saved) {
      setFailed(true);
    } else {
      const answer = await Result.tryPromise(
        async () =>
          await (forRun ? handleApproveForRun(id) : handleApprove(id, name)),
      );
      if (
        answer.isErr() ||
        (answer.value !== "sent" && answer.value !== "closed")
      ) {
        onUnconfirmed(id);
      }
    }
  };
  const allow = async (grant: ChatStandingPermission) => {
    if (busy.current || blockReason !== null) {
      return;
    }
    busy.current = true;
    setPosting(true);
    setFailed(false);
    await saveAndAnswer(grant).finally(() => {
      busy.current = false;
      setPosting(false);
    });
  };
  const deny = (
    <Button
      disabled={posting}
      disabledReason={t("common.loading")}
      variant="ghost"
      onClick={() => {
        handleDeny(id);
      }}
    >
      {t("chat.approval.deny")}
    </Button>
  );
  const always =
    permission === null ? null : (
      <Button
        disabled={allowReason !== null}
        disabledReason={allowReason}
        variant="outline"
        onClick={() => detached(allow(permission), "web-search-approval.store")}
      >
        {t("chat.approval.alwaysAllow")}
      </Button>
    );
  const run = forRun ? (
    <Button
      disabled={allowReason !== null}
      disabledReason={allowReason}
      variant={once ? "outline" : "default"}
      onClick={() => {
        handleApproveForRun(id);
      }}
    >
      {t("chat.approval.allowInConversation")}
    </Button>
  ) : null;
  const additional = always ?? run;
  const withoutOnce = additional ? (
    <DecisionBar footer cancel={deny} main={additional} />
  ) : (
    deny
  );
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="flex items-center gap-2">
        <GlobeIcon
          aria-hidden="true"
          className="text-muted-foreground size-4"
        />
        <span className="font-medium" id={titleId}>
          {t("settings.connections.permissions.search")}
        </span>
        <PermissionLink />
      </div>
      <div className="ms-6 flex flex-col gap-2">
        <p dir="auto" className="wrap-anywhere" id={askedId}>
          {query}
        </p>
        {reason !== null && (
          <p className="wrap-anywhere whitespace-pre-wrap" dir="auto">
            {reason}
          </p>
        )}
        {permission && (
          <p className="text-muted-foreground">
            {t(
              permission.harness === "codex"
                ? "chat.approval.searchAndOpen"
                : "chat.approval.searchWithoutAsking",
              { program: CHAT_LOCAL_HARNESS_NAMES[permission.harness] },
            )}
          </p>
        )}
        <div className="-mx-3 empty:hidden">{children}</div>
        {failed && (
          <RecoverableErrorStatus
            className="text-destructive"
            message={t("chat.approval.permissionFailed")}
            actions={null}
          />
        )}
        {permissionSaved && (
          <p role="status" className="text-muted-foreground">
            {t("chat.approval.permissionSaved")}
          </p>
        )}
      </div>
      {once ? (
        <DecisionBar
          footer
          cancel={deny}
          others={[additional]}
          main={
            <Button
              disabled={allowReason !== null}
              disabledReason={allowReason}
              onClick={() => {
                handleApprove(id, name);
              }}
            >
              {t("chat.approval.allowOnce")}
            </Button>
          }
        />
      ) : (
        withoutOnce
      )}
    </div>
  );
};
