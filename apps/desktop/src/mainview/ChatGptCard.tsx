import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { OpenAILogoIcon } from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";

import type {
  ChatGptFailure,
  ChatGptSignIn,
  ChatGptStatus,
} from "./chatgpt-status";
import { ChatGptPasteCallback } from "./ChatGptPasteCallback";
import type { InstallLine } from "./HarnessInstallLine";
import { AccountEmail } from "./SignedInLine";
import { SubscriptionRow } from "./SubscriptionRow";

/** The ChatGPT connection: its state, and what the user can do next. */
export const ChatGptCard = ({
  status,
  install,
  notice,
  target,
  onSignIn,
  onCancel,
  onComplete,
  onDisconnect,
  onManageUsage,
}: ChatGptCardProps) => {
  const t = useTranslations("agentSubscriptions");
  const offerNewAccount =
    status.state === "failed" && NEW_ACCOUNT_FAILURES.has(status.reason);
  const accounts =
    status.state === "signing_in" || status.accounts.length === 0 ? null : (
      <div className="flex flex-wrap gap-2">
        {status.accounts.map((account) => (
          <Button
            key={account.id}
            onClick={() => {
              onSignIn({ account: account.id, newAccount: false });
            }}
            variant="outline"
          >
            {t("continueAs", { email: account.email })}
          </Button>
        ))}
      </div>
    );
  const hasFooter =
    offerNewAccount ||
    accounts !== null ||
    status.state === "signing_in" ||
    notice !== null;
  const footer = hasFooter ? (
    <div className="flex flex-col gap-3">
      {accounts}
      {offerNewAccount ? (
        <Button
          className="self-start"
          onClick={() => {
            onSignIn({ newAccount: true });
          }}
          variant="outline"
        >
          {t("useDifferentAccount")}
        </Button>
      ) : null}
      {status.state === "signing_in" ? (
        <ChatGptPasteCallback onComplete={onComplete} />
      ) : null}
      {notice ? (
        <p
          className="text-destructive-foreground text-sm"
          role={notice === "revocationUnconfirmed" ? "status" : "alert"}
        >
          {t(NOTICE_MESSAGES[notice])}
        </p>
      ) : null}
    </div>
  ) : null;
  return (
    <SubscriptionRow
      description={
        status.state === "signed_out" ? null : (
          <ChatGptStatusLine status={status} />
        )
      }
      signedIn={status.state === "connected"}
      onManageUsage={status.state === "connected" ? onManageUsage : undefined}
      onSignOut={status.sessionStored ? onDisconnect : undefined}
      footer={footer}
      icon={<OpenAILogoIcon />}
      install={install}
      target={target}
      title={t("chatGpt")}
    >
      {status.state === "signing_in" ? (
        <Button onClick={onCancel} variant="outline">
          {t("cancel")}
        </Button>
      ) : null}
      {status.state === "signing_in" || status.state === "connected" ? null : (
        <Button
          onClick={() => {
            onSignIn({ newAccount: false });
          }}
        >
          {t("signIn")}
        </Button>
      )}
    </SubscriptionRow>
  );
};

/** One line: who is signed in, or why not. */
const ChatGptStatusLine = ({ status }: { status: ChatGptStatus }) => {
  const t = useTranslations("agentSubscriptions");
  switch (status.state) {
    case "connected":
      return <AccountEmail email={status.email} />;
    case "signed_out":
      return null;
    case "signing_in":
      return t("signingIn");
    case "needs_reconnect":
      return (
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="bg-warning size-1.75 shrink-0 rounded-full"
          />
          {t("needsReconnect")}
        </span>
      );
    case "failed":
      return t(FAILURE_MESSAGES[status.reason]);
    default:
      status satisfies never;
      return panic("Unknown ChatGPT state");
  }
};

export type ChatGptNotice =
  "actionFailed" | "pasteRejected" | "revocationUnconfirmed";

type ChatGptCardProps = {
  status: ChatGptStatus;
  /** The managed Codex CLI's install line; `null` while its status is unknown. */
  install: InstallLine;
  notice: ChatGptNotice | null;
  /** The name a settings link brings this row into view by. */
  target: string;
  onSignIn: (request: ChatGptSignIn) => void;
  onCancel: () => void;
  onComplete: (url: string) => Promise<boolean>;
  onDisconnect: () => void;
  onManageUsage: () => void;
};

const FAILURE_MESSAGES = {
  declined: "failure.declined",
  plan_usage_not_granted: "failure.planUsageNotGranted",
  different_account: "failure.differentAccount",
  state_mismatch: "failure.stateMismatch",
  timed_out: "failure.timedOut",
  browser_unavailable: "failure.browserUnavailable",
  callback_unavailable: "failure.callbackUnavailable",
  registration_incomplete: "failure.registrationIncomplete",
  code_expired: "failure.codeExpired",
  verification: "failure.verification",
  client_rejected: "failure.clientRejected",
  unreachable: "failure.unreachable",
  storage: "failure.storage",
} as const satisfies Record<ChatGptFailure, `failure.${string}`>;

const NOTICE_MESSAGES = {
  actionFailed: "notice.actionFailed",
  pasteRejected: "notice.pasteRejected",
  revocationUnconfirmed: "notice.revocationUnconfirmed",
} as const satisfies Record<ChatGptNotice, `notice.${string}`>;

/** Failures a fresh registration can fix. */
const NEW_ACCOUNT_FAILURES = new Set<ChatGptFailure>([
  "different_account",
  "client_rejected",
]);
