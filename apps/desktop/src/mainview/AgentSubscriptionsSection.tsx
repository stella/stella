import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  AntigravityLogoIcon,
  ClaudeLogoIcon,
  OpenAILogoIcon,
} from "@stll/ui/brand-icons";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import { isAntigravityStatus } from "./antigravity-status";
import type { AntigravityStatus } from "./antigravity-status";
import { AntigravityCard } from "./AntigravityCard";
import type { AntigravityCheck } from "./AntigravityCard";
import {
  CHATGPT_AUTH_CHANGED_EVENT,
  chatGptCommandError,
  chatGptLinkSignIn,
  isChatGptStatus,
} from "./chatgpt-status";
import type { ChatGptSignIn, ChatGptStatus } from "./chatgpt-status";
import { ChatGptCard } from "./ChatGptCard";
import type { ChatGptNotice } from "./ChatGptCard";
import {
  CLAUDE_CODE_AUTH_CHANGED_EVENT,
  claudeCodeLinkStartsSignIn,
  isClaudeCodeStatus,
} from "./claude-code-status";
import type { ClaudeCodeStatus } from "./claude-code-status";
import { ClaudeCodeCard } from "./ClaudeCodeCard";
import {
  HARNESS_INSTALL_CHANGED_EVENT,
  harnessInstallState,
  isHarnessStatusList,
} from "./harness-install-status";
import type { HarnessStatus, ManagedHarness } from "./harness-install-status";
import type { InstallLine } from "./HarnessInstallLine";
import { harnessInstallLine } from "./HarnessInstallLine";
import { reportMainSubscriptionFailure } from "./main-telemetry";
import { useNativeStatusMemory } from "./native-status-memory";
import { SubscriptionRow } from "./SubscriptionRow";

/** The coding agents' group, or one agent's card. `row-*` focuses the row
 *  without auto-starting a browser sign-in flow. */
export type AgentSettingsFocus =
  | "agents"
  | ManagedHarness
  | "row-codex"
  | "row-claude-code"
  | "row-antigravity";

/** How long a card brought into view stays marked, and the mark. */
const FOCUS_HIGHLIGHT_MS = 2000;
const HIGHLIGHT_ATTRIBUTE = "data-highlighted";

/** Antigravity's sign-in as its CLI last answered, and asking it again. */
const useAntigravityStatus = () => {
  const [antigravity, setAntigravity] = useState<AntigravityStatus | null>(
    null,
  );
  const [antigravityUnread, setAntigravityUnread] = useState(true);
  const [antigravityCheck, setAntigravityCheck] =
    useState<AntigravityCheck>("idle");

  const antigravityRequestSeq = useRef(0);
  const antigravityMounted = useRef(true);

  useMountEffect(() => {
    antigravityMounted.current = true;
    antigravityRequestSeq.current += 1;
    const seq = antigravityRequestSeq.current;
    void Result.tryPromise(async () =>
      invoke<unknown>("antigravity_get_status", { refresh: false }),
    ).then((result) => {
      if (
        !antigravityMounted.current ||
        antigravityRequestSeq.current !== seq
      ) {
        return undefined;
      }
      setAntigravityUnread(false);
      if (Result.isOk(result) && isAntigravityStatus(result.value)) {
        setAntigravity(result.value);
      }
      return undefined;
    });
    return () => {
      antigravityMounted.current = false;
    };
  });

  /**
   * Asks the CLI again (the native side probes it now) and shows the answer,
   * or that it could not be asked; the check shows as running until then.
   */
  const refreshAntigravity = () => {
    antigravityRequestSeq.current += 1;
    const seq = antigravityRequestSeq.current;
    setAntigravityCheck("checking");
    void Result.tryPromise(async () =>
      invoke<unknown>("antigravity_get_status", { refresh: true }),
    ).then((result) => {
      if (
        !antigravityMounted.current ||
        antigravityRequestSeq.current !== seq
      ) {
        return undefined;
      }
      const answered = Result.isOk(result) ? result.value : null;
      setAntigravity((shown) =>
        isAntigravityStatus(answered) ? answered : checkFailed(shown),
      );
      setAntigravityCheck("checked");
      return undefined;
    });
  };

  return {
    antigravity,
    antigravityCheck,
    antigravityUnread,
    refreshAntigravity,
  };
};

/**
 * AI subscriptions the local agents can use. Every row is there from the
 * start, greyed out until its status is read. It renders nothing once the
 * status commands refuse (the local agents feature is off). A
 * requested `focus` (from a `stella://settings/agents` link) is scrolled to
 * and marked briefly once its card shows, the agent's sign-in starts when it
 * needs one, and `onFocusShown` clears the request.
 */
export const AgentSubscriptionsSection = ({
  focus,
  onFocusShown,
  renderGroup,
}: {
  focus: AgentSettingsFocus | null;
  onFocusShown: () => void;
  renderGroup: (content: React.JSX.Element) => React.JSX.Element;
}) => {
  const t = useTranslations("agentSubscriptions");
  const [chatGpt, refreshChatGpt, chatGptFresh, chatGptUnread] =
    useNativeStatus<ChatGptStatus>({
      read: readChatGptStatus,
      event: CHATGPT_AUTH_CHANGED_EVENT,
      isStatus: isChatGptStatus,
    });
  const [claudeCode, refreshClaudeCode, claudeCodeFresh, claudeCodeUnread] =
    useNativeStatus<ClaudeCodeStatus>({
      read: readClaudeCodeStatus,
      event: CLAUDE_CODE_AUTH_CHANGED_EVENT,
      isStatus: isClaudeCodeStatus,
    });
  const [harnesses, refreshHarnesses] = useNativeStatus<
    readonly HarnessStatus[]
  >({
    read: readHarnessStatus,
    event: HARNESS_INSTALL_CHANGED_EVENT,
    isStatus: isHarnessStatusList,
  });
  const [notice, setNotice] = useState<ChatGptNotice | null>(null);
  const {
    antigravity,
    antigravityCheck,
    antigravityUnread,
    refreshAntigravity,
  } = useAntigravityStatus();
  const [claudeCodeFailed, setClaudeCodeFailed] = useState(false);

  // Set before a start command is sent, so a second click in the same
  // frame cannot send another.
  const starting = useRef(false);
  const startingClaudeCode = useRef(false);
  const run = async (command: () => Promise<unknown>) => {
    setNotice(null);
    const result = await Result.tryPromise(command);
    if (Result.isError(result)) {
      setNotice("actionFailed");
      return null;
    }
    return result.value;
  };

  const runClaudeCode = async (command: () => Promise<unknown>) => {
    setClaudeCodeFailed(false);
    const result = await Result.tryPromise(command);
    if (Result.isError(result)) {
      setClaudeCodeFailed(true);
      return null;
    }
    return result.value;
  };

  const signInChatGpt = ({ account, newAccount }: ChatGptSignIn) => {
    if (starting.current) {
      return;
    }
    starting.current = true;
    void run(async () =>
      invoke<unknown>("chatgpt_auth_start", {
        account: account ?? null,
        newAccount,
      }),
    ).then(() => {
      starting.current = false;
      // Shown at once, without waiting for the change event.
      refreshChatGpt();
      return undefined;
    });
  };

  const signInClaudeCode = () => {
    if (startingClaudeCode.current) {
      return;
    }
    startingClaudeCode.current = true;
    void runClaudeCode(async () =>
      invoke<unknown>("claude_code_auth_start"),
    ).then(() => {
      startingClaudeCode.current = false;
      // Shown at once, without waiting for the change event.
      refreshClaudeCode();
      return undefined;
    });
  };

  /**
   * A link naming an agent starts that agent's sign-in once its card is in
   * view, through the card's own start, unless it is signed in or a sign-in
   * already runs. A link to the whole group starts nothing.
   */
  const startSignInFor = (shownFocus: AgentSettingsFocus) => {
    switch (shownFocus) {
      case "codex": {
        const request = chatGpt === null ? null : chatGptLinkSignIn(chatGpt);
        if (request !== null) {
          signInChatGpt(request);
        }
        return;
      }
      case "claude-code":
        if (claudeCode !== null && claudeCodeLinkStartsSignIn(claudeCode)) {
          signInClaudeCode();
        }
        return;
      case "agents":
      case "row-codex":
      case "row-claude-code":
      case "row-antigravity":
        return;
      default:
        shownFocus satisfies never;
        panic("Unknown agent settings focus");
    }
  };

  useFocusRequest({
    focus,
    onShown: (shownFocus) => {
      startSignInFor(shownFocus);
      onFocusShown();
    },
    shown: shownFocusMap({
      antigravityReady: !antigravityUnread && antigravity !== null,
      chatGptReady: chatGptFresh && chatGpt !== null,
      claudeCodeReady: claudeCodeFresh && claudeCode !== null,
    }),
  });

  if (
    chatGpt === null &&
    claudeCode === null &&
    antigravity === null &&
    !chatGptUnread &&
    !claudeCodeUnread &&
    !antigravityUnread
  ) {
    return null;
  }

  /** The CLI's install line; a refused command shows the card's notice. */
  const installLine = ({ harness, name, onFailed, unread }: InstallLineOf) => {
    const state = harnessInstallState(harnesses, harness);
    if (state === null) {
      return null;
    }
    const send = (command: () => Promise<unknown>) => {
      void Result.tryPromise(command).then((result) => {
        if (Result.isError(result)) {
          onFailed();
        }
        // Shown at once, without waiting for the change event.
        refreshHarnesses();
        return undefined;
      });
    };
    return harnessInstallLine({
      t,
      name,
      state,
      signingIn:
        (harness === "codex" ? chatGpt : claudeCode)?.state === "signing_in",
      secondary:
        harness === "codex" &&
        chatGpt !== null &&
        chatGpt.state !== "connected" &&
        chatGpt.state !== "signing_in",
      disabledReason: unread ? t("antigravity.checking") : undefined,
      onCancel: (operationId) => {
        send(async () =>
          invoke("harness_cancel_install", { harness, operationId }),
        );
      },
      onInstall: () => {
        send(async () => invoke("harness_install", { harness }));
      },
    });
  };

  const chatGptInstall = installLine({
    harness: "codex",
    name: "Codex",
    onFailed: () => {
      setNotice("actionFailed");
    },
    unread: chatGpt === null,
  });
  const claudeCodeInstall = installLine({
    harness: "claude-code",
    name: "Claude Code",
    onFailed: () => {
      setClaudeCodeFailed(true);
    },
    unread: claudeCode === null,
  });

  const chatGptCard =
    chatGpt === null ? (
      <UnreadSubscription
        install={chatGptInstall}
        logo={<OpenAILogoIcon />}
        title={t("chatGpt")}
        unread={chatGptUnread}
      />
    ) : (
      <ChatGptCard
        target={settingsTarget("codex")}
        install={chatGptInstall}
        notice={notice}
        onCancel={() => {
          void run(async () => invoke("chatgpt_auth_cancel"));
        }}
        onComplete={async (url) => {
          const result = await Result.tryPromise(async () =>
            invoke("chatgpt_auth_complete", { url }),
          );
          if (Result.isOk(result)) {
            setNotice(null);
            return true;
          }
          setNotice(
            chatGptCommandError(result.error) === "not_this_sign_in"
              ? "pasteRejected"
              : "actionFailed",
          );
          return false;
        }}
        onDisconnect={() => {
          void run(async () => invoke<unknown>("chatgpt_auth_disconnect")).then(
            (value) => {
              if (
                typeof value === "object" &&
                value !== null &&
                "revocationConfirmed" in value &&
                value.revocationConfirmed === false
              ) {
                setNotice("revocationUnconfirmed");
              }
              return undefined;
            },
          );
        }}
        onManageUsage={() => {
          void run(async () => invoke("chatgpt_auth_open_usage"));
        }}
        onSignIn={signInChatGpt}
        status={chatGpt}
      />
    );

  const claudeCodeCard =
    claudeCode === null ? (
      <UnreadSubscription
        install={claudeCodeInstall}
        logo={<ClaudeLogoIcon />}
        title={t("claudeCode.title")}
        unread={claudeCodeUnread}
      />
    ) : (
      <ClaudeCodeCard
        actionFailed={claudeCodeFailed}
        target={settingsTarget("claude-code")}
        install={claudeCodeInstall}
        onCancel={() => {
          void runClaudeCode(async () => invoke("claude_code_auth_cancel"));
        }}
        onOpenSignInPage={() => {
          void runClaudeCode(async () =>
            invoke("claude_code_auth_open_sign_in_page"),
          );
        }}
        onSignIn={signInClaudeCode}
        onSignOut={() => {
          void runClaudeCode(async () => invoke("claude_code_auth_sign_out"));
        }}
        onCheckAgain={refreshClaudeCode}
        status={claudeCode}
      />
    );

  const antigravityCard =
    antigravity === null ? (
      <UnreadSubscription
        install={null}
        logo={<AntigravityLogoIcon />}
        title={t("antigravity.title")}
        unread={antigravityUnread}
      />
    ) : (
      <AntigravityCard
        check={antigravityCheck}
        onCheckAgain={refreshAntigravity}
        status={antigravity}
      />
    );

  // One row per subscription, each the same shape (`SettingsRow`): the
  // mark in its own column, then the name, status and footer on one edge.
  return renderGroup(
    <div
      className="data-highlighted:bg-muted outline-none"
      data-settings-target={settingsTarget("agents")}
      tabIndex={-1}
    >
      {/* Reserve the same two lines for each provider. A short name and a
          clipped address need less room than a general settings field. */}
      <ul className="divide-border flex flex-col divide-y [&_span:has(>[data-slot=settings-row-title])]:min-w-24 [&_span:has(>[data-slot=settings-row-title])]:basis-24 [&>li>div:first-child]:min-h-17 [&>li>div:first-child]:py-1.5">
        {chatGptCard}
        {claudeCodeCard}
        {antigravityCard}
      </ul>
    </div>,
  );
};

type InstallLineOf = {
  harness: ManagedHarness;
  /** The CLI's product name, never translated. */
  name: string;
  onFailed: () => void;
  /** Its row is still greyed out, so nothing can be installed from it. */
  unread: boolean;
};

/**
 * A subscription whose status has not been read yet: its row, greyed out, in
 * the place its card takes. Nothing once the read was refused.
 */
const UnreadSubscription = ({
  install,
  logo,
  title,
  unread,
}: {
  install: InstallLine;
  logo: React.JSX.Element;
  title: string;
  unread: boolean;
}) => {
  const t = useTranslations("agentSubscriptions");
  if (!unread) {
    return null;
  }
  return (
    <SubscriptionRow
      description={<span role="status">{t("antigravity.checking")}</span>}
      disabled
      install={install}
      icon={logo}
      title={title}
    />
  );
};

/** Which focus targets have read their live status in this mount. */
const shownFocusMap = ({
  antigravityReady,
  chatGptReady,
  claudeCodeReady,
}: {
  antigravityReady: boolean;
  chatGptReady: boolean;
  claudeCodeReady: boolean;
}): Record<AgentSettingsFocus, boolean> => ({
  agents: chatGptReady || claudeCodeReady,
  codex: chatGptReady,
  "claude-code": claudeCodeReady,
  "row-codex": chatGptReady,
  "row-claude-code": claudeCodeReady,
  "row-antigravity": antigravityReady,
});

/** The `data-settings-target` a settings link to `focus` brings into view. */
const settingsTarget = (focus: AgentSettingsFocus) => {
  if (focus === "agents") {
    return "agents";
  }
  const normalized = focus.startsWith("row-") ? focus.slice(4) : focus;
  return `agents-${normalized}`;
};

/** A failed check keeps what is installed, and says the sign-in is unknown. */
const checkFailed = (
  shown: AntigravityStatus | null,
): AntigravityStatus | null => {
  if (shown === null || shown.state === "not_installed") {
    return shown;
  }
  return { state: "unchecked", version: shown.version, reason: "check_failed" };
};

/**
 * Scrolls to the requested card once it shows, moves focus there for a
 * keyboard or screen reader, marks it for a moment and then reports the
 * request shown, once per request, so showing General again later does not
 * repeat it. The mark
 * is a data attribute on the card's own element, which outlives the request.
 */
const useFocusRequest = ({
  focus,
  onShown,
  shown,
}: {
  focus: AgentSettingsFocus | null;
  onShown: (focus: AgentSettingsFocus) => void;
  shown: Record<AgentSettingsFocus, boolean>;
}) => {
  const ready = focus !== null && shown[focus];
  useExternalSyncEffect(() => {
    if (focus === null || !ready) {
      return;
    }
    const target = document.querySelector<HTMLElement>(
      `[data-settings-target="${settingsTarget(focus)}"]`,
    );
    if (target === null) {
      return;
    }
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    target.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "center",
    });
    target.focus({ preventScroll: true });
    target.toggleAttribute(HIGHLIGHT_ATTRIBUTE, true);
    window.setTimeout(() => {
      target.toggleAttribute(HIGHLIGHT_ATTRIBUTE, false);
    }, FOCUS_HIGHLIGHT_MS);
    onShown(focus);
  }, [focus, ready, onShown]);
};

const readChatGptStatus = async () =>
  invoke<unknown>("chatgpt_auth_get_status");
const readClaudeCodeStatus = async () =>
  invoke<unknown>("claude_code_auth_get_status");
const readHarnessStatus = async () => invoke<unknown>("harness_get_status");

/**
 * A native status, read when its change event is live, again on every
 * change and whenever `refresh` is called. `null` while unread, refused
 * (the local agents feature is off) or malformed. Under a
 * `NativeStatusMemoryProvider` it starts from the last answer the provider
 * remembers, until this mount's first read answers; `fresh` says that read
 * has answered, so an action never starts from a remembered status.
 * `unread` says no read has ever answered, here or remembered, so `null`
 * does not mean refused.
 */
export const useNativeStatus = <T,>({
  read,
  event,
  isStatus,
}: {
  read: () => Promise<unknown>;
  event: string;
  isStatus: (value: unknown) => value is T;
}) => {
  const memory = useNativeStatusMemory();
  const [status, setStatusShown] = useState<T | null>(() => {
    const last = memory?.get(read);
    return last !== undefined && isStatus(last) ? last : null;
  });
  const [fresh, setFresh] = useState(false);
  const [unread, setUnread] = useState(() => memory?.has(read) !== true);
  // The mounted effect's ordered read; a no-op outside it.
  const refreshLive = useRef<() => void>(() => undefined);
  useExternalSyncEffect(() => {
    let disposed = false;
    const setStatus = (next: T | null) => {
      memory?.set(read, next);
      setStatusShown(next);
      setFresh(true);
      setUnread(false);
    };
    let latest = 0;
    const refresh = async () => {
      latest += 1;
      const current = latest;
      const result = await Result.tryPromise(read);
      if (disposed || current !== latest) {
        return;
      }
      setStatus(
        Result.isOk(result) && isStatus(result.value) ? result.value : null,
      );
    };
    refreshLive.current = () => {
      void refresh();
    };
    const stop = subscribeDesktopEvent<unknown>({
      event,
      handler: () => {
        void refresh();
      },
      onError: (rejection) => {
        reportMainSubscriptionFailure(rejection);
        setStatus(null);
      },
      onSubscribed: () => {
        void refresh();
      },
    });
    return () => {
      disposed = true;
      refreshLive.current = () => undefined;
      stop();
    };
  }, [read, event, isStatus, memory]);
  // Reads again in order with the change events, so an older answer never
  // replaces a newer one.
  const refresh = () => {
    refreshLive.current();
  };
  return [status, refresh, fresh, unread] as const;
};
