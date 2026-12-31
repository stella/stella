import { useTranslations } from "use-intl";

import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import { AGENT_HARNESS_NAMES } from "@stll/api-contract/ai-execution";
import type { ChatLocalRunHarness } from "@stll/api-contract/chat-run-target";
import { startedActionsText } from "@stll/api-contract/chat-started-actions";

import { useAskedToolTitle } from "@/components/local-run-subtitle";
import { useCan } from "@/components/role";
import {
  accountFailure,
  CHAT_FAILURE_KEYS,
  harnessFailureKey,
} from "@/state/chat-failure";
import type { ChatEntry } from "@/state/chat-messages";

type FailureTextOptions = {
  failure: AIErrorKind;
  /** The provider the failure names, if it names one. */
  provider: string | undefined;
  /** The agent on the computer the failure names, if it names one. */
  harness: ChatLocalRunHarness | undefined;
  /** The answer's parts, for what its turn did before it ended. */
  answerParts: ChatEntry["answerParts"];
};

type FailureText = {
  reason: string;
  /** Where the reader changes what the reason names, or null where it names
   *  nothing to change: the app has no AI settings of its own. */
  whereToChange: string | null;
};

/**
 * Says why an answer failed. Whoever may change the organization's AI
 * settings reads which provider refused its account and what to do there;
 * anyone else, whom to ask.
 */
export const useChatFailureText = () => {
  const t = useTranslations("chat");
  const mayChangeSettings = useCan({ organizationSettings: ["update"] });
  const title = useAskedToolTitle();
  return ({
    answerParts,
    failure,
    harness,
    provider,
  }: FailureTextOptions): FailureText => {
    const started =
      failure === "empty_completion" && answerParts !== undefined
        ? startedActionsText(answerParts, {
            title,
            delegated: () => t("emptyReply.delegated"),
            list: (names) => names.join(", "),
            more: (values) => t("emptyReply.more", values),
            done: (values) => t("emptyReply.done", values),
            unknown: (values) => t("emptyReply.unknown", values),
            mixed: (values) => t("emptyReply.mixed", values),
          })
        : null;
    if (started !== null) {
      return { reason: started, whereToChange: null };
    }
    const named = harnessFailureKey(failure);
    if (named !== null && harness !== undefined) {
      return {
        reason: t(`failure.${named}`, {
          harness: AGENT_HARNESS_NAMES[harness],
        }),
        whereToChange: null,
      };
    }
    const account = accountFailure({ failure, mayChangeSettings, provider });
    if (account === null) {
      return {
        reason: t(`failure.${CHAT_FAILURE_KEYS[failure]}`),
        whereToChange: null,
      };
    }
    return {
      reason: t(`accountFailure.${account.key}`, {
        provider:
          account.name.type === "brand"
            ? account.name.brand
            : t(`accountFailure.${account.name.key}`),
      }),
      whereToChange:
        account.key === "key" ? t("accountFailure.whereToChange") : null,
    };
  };
};
