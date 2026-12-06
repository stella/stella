import { useTranslations } from "use-intl";

import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import type {
  SharedChatRefusal,
  SharedChatRefusalCode,
} from "@/state/chat-thread-shares";

/**
 * Each refusal particular to a shared chat, in the words the web uses. The
 * map is total, so a code the contract adds fails the typecheck here until
 * it has its sentence.
 */
const REFUSAL_KEYS = {
  [CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeNotMember]: "inviteeNotMember",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess]:
    "inviteeLacksMatterAccess",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeIsOwner]: "inviteeIsOwner",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.alreadyParticipant]: "alreadyParticipant",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.limitReached]: "limitReached",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notParticipant]: "notParticipant",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.threadHasNoMatter]: "threadHasNoMatter",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notSharedWithMatter]: "notSharedWithMatter",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.matterShareCannotBeLeft]:
    "matterShareCannotBeLeft",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly]: "ownerOnly",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly]: "viewOnly",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.coworkUnavailableForLocalRun]:
    "coworkUnavailableForLocalRun",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.localRunUnavailableWhileCoworking]:
    "localRunUnavailableWhileCoworking",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked]: "scopeLocked",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.turnRunning]: "turnRunning",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender]:
    "notQueuedMessageSender",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteWhileQueued]: "rewriteWhileQueued",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteTooLong]: "rewriteTooLong",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender]: "notTurnSender",
  [CHAT_QUEUE_ERROR_CODE.senderFull]: "senderFull",
} as const satisfies Record<SharedChatRefusalCode, string>;

/**
 * Says why a shared chat refused something. A refusal that names matters
 * names them: the ones a colleague being added cannot open (`invitee` is
 * who), or the ones a message would bring in that someone in the chat
 * cannot open.
 */
export const useSharedChatRefusalText = (): ((
  refusal: SharedChatRefusal,
  invitee?: string,
) => string) => {
  const t = useTranslations("chat.shareRefusal");
  const share = useTranslations("chat.share");
  return ({ code, matters }, invitee) => {
    const named = matters.join(", ");
    if (
      code === CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess &&
      invitee !== undefined &&
      named !== ""
    ) {
      return share("refusalLacksMatterAccess", {
        matters: named,
        name: invitee,
      });
    }
    if (code === CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked && named !== "") {
      return t("scopeLockedMatters", { matters: named });
    }
    return t(REFUSAL_KEYS[code]);
  };
};
