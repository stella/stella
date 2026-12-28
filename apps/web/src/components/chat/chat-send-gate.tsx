import { useRef } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_KIND,
  cloudRunTargetWithinThread,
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
  "runTarget" | "awaitRunTarget"
> & {
  /** `null` where the member has no place to choose. */
  models: Pick<ChatComposerModels["models"], "state"> | null;
};

/**
 * For a surface with no Run on choice, whose turns only stella's own models
 * drive: stella, within the level of the chat at `thread` (a chat that stores
 * none runs at the default one), so a turn sent from it leaves that level as
 * it is.
 */
export const pinnedToCloud = (
  thread: ChatRunTarget = CHAT_CLOUD_RUN_TARGET,
) => {
  const runTarget = cloudRunTargetWithinThread(thread);
  return {
    models: null,
    runTarget,
    awaitRunTarget: async (isAvailable) =>
      (await isAvailable(runTarget)) ? runTarget : null,
  } satisfies ChatTurnTarget;
};

/** Where a turn runs, or why it is held back; the member was told why. */
export type ChatSendPlace =
  | { type: "open"; runTarget: ChatRunTarget }
  /** `choice-unsettled`: the chat's choice was not stored or read, or is
   *  another one than was shown. */
  | { type: "held"; reason: "ai-unavailable" | "choice-unsettled" };

/**
 * Whether a chat can send, for the place its next turn runs. Everything that
 * starts a turn takes this and not a yes or no, so no chat asks for a cloud
 * model its turn does not use.
 */
export type ChatSendGate = {
  availability: AIAvailabilityStatus;
  /** Why Send is off, for its tooltip; `undefined` while it is on. */
  blockReason: string | undefined;
  /**
   * Asks again right before a send, for the chat shown at the call: where the
   * turn runs, which the send carries as it is, or `null` to hold it back.
   */
  ensureAvailable: () => Promise<ChatRunTarget | null>;
  /** The same question, for a caller that words the hold itself. */
  awaitPlace: () => Promise<ChatSendPlace>;
};

/**
 * A turn on the member's computer needs no cloud model: the composer's Run on
 * states and the turn itself say what that computer cannot do. What bars the
 * member from AI everywhere bars it there too.
 */
export const useChatSendGate = ({
  models,
  runTarget,
  awaitRunTarget,
}: ChatTurnTarget): ChatSendGate => {
  const t = useTranslations();
  const gate = useAIKeyGate("chat.send");
  const cloudBlockReason = useCloudBlockReason();
  const needsCloudAnswer = (target: ChatRunTarget) =>
    target.kind === CHAT_RUN_TARGET_KIND.cloud || gate.memberBarred;
  const awaitPlace = async (): Promise<ChatSendPlace> => {
    let reason: Extract<ChatSendPlace, { type: "held" }>["reason"] =
      "choice-unsettled";
    const target = await awaitRunTarget(async (asked) => {
      const isAvailable =
        !needsCloudAnswer(asked) || (await gate.ensureAIAvailable());
      reason = isAvailable ? "choice-unsettled" : "ai-unavailable";
      return isAvailable;
    });
    return target === null
      ? { type: "held", reason }
      : { type: "open", runTarget: target };
  };
  const ensureAvailable = async () => {
    const place = await awaitPlace();
    return place.type === "open" ? place.runTarget : null;
  };
  // A place that could not be read is read again by the send itself, so only
  // what bars the member everywhere is said before it.
  const isCloudAsked =
    runTarget === null
      ? models?.state.type === "loading" || gate.memberBarred
      : needsCloudAnswer(runTarget);
  if (!isCloudAsked) {
    return {
      availability: "available",
      blockReason: undefined,
      ensureAvailable,
      awaitPlace,
    };
  }
  // A chat reads as in the cloud until its own choice is known, so nothing
  // is said about a cloud model it may not need.
  return gate.availability === "unavailable" && models?.state.type === "loading"
    ? {
        availability: "pending",
        blockReason: t("common.loading"),
        ensureAvailable,
        awaitPlace,
      }
    : {
        availability: gate.availability,
        blockReason: cloudBlockReason,
        ensureAvailable,
        awaitPlace,
      };
};

/**
 * Asks for a provider when a page opens whose chat cannot send without one,
 * and again only if it could send in between. The page is where this is called,
 * so call it outside anything keyed by the chat: another chat started in the
 * page then does not ask. The answer is read again while the page stays open;
 * the same "no" does not bring back a dialog the member closed.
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
