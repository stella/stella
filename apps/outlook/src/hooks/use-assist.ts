import { useState } from "react";

import { Result } from "better-result";
import { useLocale } from "use-intl";

import type { AIRanOn } from "@stll/api-contract/ai-execution";
import {
  parseOutlookAIDraftResponse,
  parseOutlookAISummaryResponse,
} from "@stll/api-contract/outlook-ai";
import { EMAIL_SKILL_REFUSAL_CODE } from "@stll/api-contract/outlook-ai-codes";

import {
  buildAIAskRequest,
  buildAIDraftRequest,
  buildAISummaryRequest,
} from "@/hooks/ai-request.logic";
import {
  type AssistRequest,
  type AssistTurn,
  type AssistTurnState,
  createAssistTurns,
} from "@/hooks/assist-turns.logic";
import { type AskEmailSource, parseAskEmailResponse } from "@/lib/api-schemas";
import { requestOutlookApi } from "@/lib/outlook-api-client";
import {
  OutlookAPIError,
  outlookUserErrorMessage,
} from "@/lib/outlook-api-error";

const AI_REQUEST_TIMEOUT_MS = 70_000;
/** Older turns drop off; the pane is a working surface, not a history. */
const MAX_TURNS = 6;

const request = async ({
  instruction,
  prompt,
  language,
  kind,
  skill,
  snapshot,
  workspaceId,
}: AssistRequest & { language: string }): Promise<{
  sources: AskEmailSource[];
  text: string;
  ranOn: AIRanOn;
}> => {
  if (kind === "summary") {
    const response = await requestOutlookApi({
      body: buildAISummaryRequest({ text: snapshot.bodyText }),
      method: "POST",
      parse: parseOutlookAISummaryResponse,
      path: "/ai/summarize",
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
    return { sources: [], text: response.summary, ranOn: response.ranOn };
  }
  if (kind === "draft") {
    const response = await requestOutlookApi({
      body: buildAIDraftRequest({
        intent: instruction,
        skill: skill?.chat.id ?? null,
        snapshot,
        workspaceId,
      }),
      method: "POST",
      parse: parseOutlookAIDraftResponse,
      path: "/ai/draft-email",
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
    return { sources: [], text: response.draft, ranOn: response.ranOn };
  }
  const response = await requestOutlookApi({
    body: buildAIAskRequest({
      question: instruction,
      // Without a typed question the task text carries no language preference.
      language: skill && !prompt ? language : undefined,
      skill: skill?.chat.id ?? null,
      snapshot,
      workspaceId,
    }),
    method: "POST",
    parse: parseAskEmailResponse,
    path: "/ai/ask-email",
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });
  return {
    sources: response.sources,
    text: response.answer,
    ranOn: response.ranOn,
  };
};

/** What a turn that got no answer says, in the pane's language. */
export type AssistErrorWords = {
  fallback: string;
  skillNeedsChat: string;
  skillNotFound: string;
};

export const assistFailure = (
  error: unknown,
  words: AssistErrorWords,
): Extract<AssistTurnState, { type: "error" }> => {
  if (!(error instanceof OutlookAPIError)) {
    return { message: words.fallback, next: "retry", type: "error" };
  }
  if (error.code === EMAIL_SKILL_REFUSAL_CODE.needsChat) {
    return { message: words.skillNeedsChat, next: "chat", type: "error" };
  }
  if (error.code === EMAIL_SKILL_REFUSAL_CODE.notFound) {
    return { message: words.skillNotFound, next: "none", type: "error" };
  }
  return {
    message: outlookUserErrorMessage(error, words.fallback),
    next: "retry",
    type: "error",
  };
};

/**
 * The assistant's turns for one email, newest last: summaries, answers and
 * reply drafts, each loading, ready or failed on its own.
 */
export const useAssist = (words: AssistErrorWords) => {
  const language = useLocale();
  const [turns, setTurns] = useState<AssistTurn[]>([]);
  const [assist] = useState(() =>
    createAssistTurns({
      errorFallback: words.fallback,
      maxTurns: MAX_TURNS,
      newId: () => crypto.randomUUID(),
      onChange: setTurns,
      send: async (args) => {
        const result = await Result.tryPromise({
          catch: (cause) => cause,
          try: async () => await request({ ...args, language }),
        });
        if (Result.isError(result)) {
          return assistFailure(result.error, words);
        }
        return {
          sources: result.value.sources,
          text: result.value.text,
          ranOn: result.value.ranOn,
          type: "ready",
        };
      },
    }),
  );

  return {
    ask: assist.ask,
    isBusy: turns.some((turn) => turn.state.type === "loading"),
    retry: assist.retry,
    turns,
  };
};
