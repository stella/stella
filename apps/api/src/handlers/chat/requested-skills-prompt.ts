import type { Result } from "better-result";

import type { SafeDbError } from "@/api/db/safe-db-types";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { chatPartText } from "@/api/handlers/chat/chat-message-parts";
import { buildRequestedSkillsSection } from "@/api/handlers/chat/chat-prompt";
import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { resolveRequestedSkills } from "@/api/lib/agent-skills/requested-skills";
import type { ResolveRequestedSkillsOptions } from "@/api/lib/agent-skills/requested-skills";
import { extractSkillRefSlugs } from "@/api/lib/agent-skills/skill-refs";
import { tryLibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import type { LibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";

type RequestedSkillsPromptOptions = Omit<
  ResolveRequestedSkillsOptions,
  "activeSkillId" | "messageText" | "use"
> & {
  activeSkillContext: ActiveChatSkillContext | null;
  messages: readonly ChatMessage[];
  /** Where the turn runs, which decides how the model reaches a skill's rest. */
  promptTarget: ChatPromptTarget;
};

/**
 * The prompt section carrying the skills the latest user message references
 * explicitly. They load for the whole turn, continuations included, so the
 * pick never depends on the model.
 */
export const loadRequestedSkillsPrompt = async ({
  activeSkillContext,
  messages,
  promptTarget,
  ...options
}: RequestedSkillsPromptOptions): Promise<Result<string, SafeDbError>> => {
  const latest = latestUserMessage(messages);
  const operationKey = chatSkillUseOperationKey(messages);
  const requested = await resolveRequestedSkills({
    ...options,
    activeSkillId: activeSkillContext?.id ?? undefined,
    messageText: messageText(latest),
    // Each turn of the message, continuations included, loads the same
    // skills again; the message names the use, so it counts once.
    use:
      operationKey === undefined
        ? { type: "not-counted" }
        : {
            type: "counted",
            organizationId: options.organizationId,
            userId: options.userId,
            operationKey,
          },
  });
  return requested.map((skills) =>
    buildRequestedSkillsSection(skills, promptTarget),
  );
};

/**
 * The operation a skill handed to the model in this turn is used for: the
 * latest user message, which every turn of it (continuations included)
 * shares, so a skill counts once per message. Undefined when no message names it.
 */
export const chatSkillUseOperationKey = (
  messages: readonly Pick<ChatMessage, "id" | "parts" | "role">[],
): LibraryUseOperationKey | undefined => {
  const latest = latestUserMessage(messages);
  return latest === undefined
    ? undefined
    : (tryLibraryUseOperationKey("chat-message", latest.id) ?? undefined);
};

/**
 * The skills the latest user message references explicitly, by slug: the
 * user's own invocation, which is what lets a `manual` skill into the turn.
 */
export const requestedSkillNames = (
  messages: readonly Pick<ChatMessage, "parts" | "role">[],
): ReadonlySet<string> =>
  new Set(extractSkillRefSlugs(latestUserMessageText(messages)));

const latestUserMessage = <Message extends Pick<ChatMessage, "parts" | "role">>(
  messages: readonly Message[],
): Message | undefined =>
  messages.findLast((message) => message.role === "user");

const messageText = (
  message: Pick<ChatMessage, "parts"> | undefined,
): string =>
  message === undefined
    ? ""
    : message.parts.map((part) => chatPartText(part) ?? "").join("\n");

const latestUserMessageText = (
  messages: readonly Pick<ChatMessage, "parts" | "role">[],
): string => messageText(latestUserMessage(messages));
