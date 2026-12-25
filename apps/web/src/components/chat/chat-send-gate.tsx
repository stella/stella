import { useRef } from "react";
import type { ReactNode } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_KIND,
} from "@stll/api-contract/chat-run-target";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { AI_PROVIDER_CONFIGURATION } from "@stll/api-contract/organization-ai-availability";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";

import type { ChatComposerModels } from "@/components/chat/use-chat-composer-models";
import {
  aiUnavailableMessageKey,
  useAIKeyGate,
  useAIUnavailableState,
} from "@/components/require-ai-key";
import type { AIAvailabilityStatus } from "@/components/require-ai-key";

/** Where a chat's next turn runs: as its composer shows it, and at a send. */
type ChatTurnTarget = Pick<
  ChatComposerModels,
  "runTarget" | "getRunTarget" | "awaitStart"
> & {
  /** `null` where the member has no place to choose. */
  models: Pick<ChatComposerModels["models"], "state"> | null;
};

/** For a chat whose turns need tools only stella's own models drive. */
export const CHAT_PINNED_TO_CLOUD = {
  models: null,
  runTarget: CHAT_CLOUD_RUN_TARGET,
  getRunTarget: () => CHAT_CLOUD_RUN_TARGET,
  awaitStart: async () => await Promise.resolve(Result.ok(undefined)),
} as const satisfies ChatTurnTarget;

/**
 * Whether a chat can send, for the place its next turn runs. Everything that
 * starts a turn takes this and not a yes or no, so no chat asks for a cloud
 * model its turn does not use.
 */
export type ChatSendGate = {
  availability: AIAvailabilityStatus;
  /** Why Send is off, for its tooltip; `undefined` while it is on. */
  blockReason: string | undefined;
  /** Asks again right before a send, for the target that turn carries. */
  ensureAvailable: () => Promise<boolean>;
};

/**
 * A turn on the member's computer needs no cloud model: the composer's Run on
 * states and the turn itself say what that computer cannot do. What bars the
 * member from AI everywhere bars it there too.
 */
export const useChatSendGate = ({
  models,
  runTarget,
  getRunTarget,
  awaitStart,
}: ChatTurnTarget): ChatSendGate => {
  const t = useTranslations();
  const gate = useAIKeyGate("chat.send");
  const cloudBlockReason = useCloudBlockReason();
  const needsCloudAnswer = (target: ChatRunTarget) =>
    target.kind === CHAT_RUN_TARGET_KIND.cloud || gate.memberBarred;
  const ensureAvailable = async () => {
    // Until the start is read the target is no answer: asking for a provider
    // on it could be for a model the turn does not use.
    if (Result.isError(await awaitStart())) {
      return false;
    }
    return needsCloudAnswer(getRunTarget())
      ? await gate.ensureAIAvailable()
      : true;
  };
  if (!needsCloudAnswer(runTarget)) {
    return {
      availability: "available",
      blockReason: undefined,
      ensureAvailable,
    };
  }
  // A chat reads as in the cloud until its own choice is known, so nothing
  // is said about a cloud model it may not need.
  return gate.availability === "unavailable" && models?.state.type === "loading"
    ? {
        availability: "pending",
        blockReason: t("common.loading"),
        ensureAvailable,
      }
    : {
        availability: gate.availability,
        blockReason: cloudBlockReason,
        ensureAvailable,
      };
};

/**
 * Asks for a provider when a page opens whose chat cannot send without one,
 * and again only if it could send in between: once per opened page, so another
 * chat started in it does not ask. The answer is read again while the page
 * stays open; the same "no" does not bring back a dialog the member closed.
 */
export const useChatKeyPrompt = ({
  availability,
}: Pick<ChatSendGate, "availability">): void => {
  const { openIfAIUnavailable } = useAIKeyGate("chat.send");
  const asked = useRef(false);
  useExternalSyncEffect(() => {
    if (availability === "available") {
      asked.current = false;
    }
    if (availability === "unavailable" && !asked.current) {
      asked.current = openIfAIUnavailable();
    }
  }, [availability, openIfAIUnavailable]);
};

const useCloudBlockReason = () => {
  const t = useTranslations();
  const { availability } = useAIKeyGate("chat.send");
  const state = useAIUnavailableState();
  if (availability === "pending") {
    return t("common.loading");
  }
  if (state === null) {
    return undefined;
  }
  switch (state.type) {
    case "unavailable":
      return t("chat.sendErrorProviderUnavailable");
    case "configurationRequired":
      return t(aiUnavailableMessageKey(state.availability));
    default:
      state satisfies never;
      return panic("Unhandled AI send availability state");
  }
};

type ChatSendGateNoticeProps = { sendGate: ChatSendGate };

/**
 * Why a chat cannot send, and what to do about it; nothing while it can. Nor
 * during the first read: the composer's Send waits for that, so the page does
 * not move when it ends. A later read leaves what is shown. Each composer that
 * takes a send gate shows it above its box, so no page turns Send off without a
 * way to go on. The surface is opaque: a docked composer floats over a document.
 */
export const ChatSendGateNotice = ({ sendGate }: ChatSendGateNoticeProps) => {
  const state = useAIUnavailableState();
  const t = useTranslations();
  if (state === null || sendGate.availability !== "unavailable") {
    return null;
  }
  switch (state.type) {
    case "unavailable":
      return (
        <ChatSendGateNoticeFrame>
          <p>{t("chat.sendErrorProviderUnavailable")}</p>
          <Button
            size="sm"
            variant="ghost"
            loading={state.retrying}
            onClick={state.retry}
          >
            {t("common.retry")}
          </Button>
        </ChatSendGateNoticeFrame>
      );
    case "configurationRequired":
      return (
        <ChatSendGateNoticeFrame>
          <p>{t(aiUnavailableMessageKey(state.availability))}</p>
          {state.availability.providerConfiguration === "allowed" ? (
            <ConnectProviderButton />
          ) : null}
          {/* Nothing a retry reads can change for a restricted account. */}
          {state.availability.providerConfiguration ===
          AI_PROVIDER_CONFIGURATION.accountRestricted ? null : (
            <Button
              size="sm"
              variant="ghost"
              loading={state.retrying}
              onClick={state.retry}
            >
              {t("common.retry")}
            </Button>
          )}
        </ChatSendGateNoticeFrame>
      );
    default:
      state satisfies never;
      return panic("Unhandled AI availability feedback state");
  }
};

const ConnectProviderButton = () => {
  const { openAIKeyDialog } = useAIKeyGate("chat.send");
  const t = useTranslations();
  return (
    <Button size="sm" variant="ghost" onClick={openAIKeyDialog}>
      {t("ai.keyRequired.cta")}
    </Button>
  );
};

const ChatSendGateNoticeFrame = ({ children }: { children: ReactNode }) => (
  <div className="bg-background mb-2 shrink-0 rounded-md">
    <div
      role="status"
      className="bg-muted text-muted-foreground flex flex-wrap items-center gap-3 rounded-md p-3 text-sm"
    >
      {children}
    </div>
  </div>
);
