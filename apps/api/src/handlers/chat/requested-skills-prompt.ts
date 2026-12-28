import type { Result } from "better-result";

import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { chatPartText } from "@/api/handlers/chat/chat-message-parts";
import { buildRequestedSkillsSection } from "@/api/handlers/chat/chat-prompt";
import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import { promptSection } from "@/api/handlers/chat/prompt-sections";
import type { PromptSection } from "@/api/handlers/chat/prompt-sections";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { resolveRequestedSkills } from "@/api/lib/agent-skills/requested-skills";
import type { ResolveRequestedSkillsOptions } from "@/api/lib/agent-skills/requested-skills";
import { extractSkillRefSlugs } from "@/api/lib/agent-skills/skill-refs";
import {
  activeSkillRead,
  CHAT_SKILL_SOURCE,
} from "@/api/lib/agent-skills/skills";
import type {
  ChatSkillLoadError,
  LoadedChatSkill,
} from "@/api/lib/agent-skills/skills";
import type { SafeId } from "@/api/lib/branded-types";
import { tryLibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import type {
  LibraryUse,
  LibraryUseOperationKey,
} from "@/api/lib/templates/library-usage/record";

type RequestedSkillsPromptOptions = Omit<
  ResolveRequestedSkillsOptions,
  "activeSkill" | "messageText"
> & {
  activeSkillContext: ActiveChatSkillContext | null;
  messages: readonly ChatMessage[];
  /** Where the turn runs, which decides how the model reaches a skill's rest. */
  promptTarget: ChatPromptTarget;
};

/** The requested skills' prompt section, and the uses the turn amounts to
 *  once it is dispatched. */
export type RequestedSkillsPrompt = {
  section: PromptSection;
  uses: readonly LibraryUse[];
};

/**
 * The prompt section carrying the skills the latest user message references
 * explicitly. They load for the whole turn, continuations included, so the
 * pick never depends on the model.
 *
 * The uses are returned, not recorded: a turn stopped before dispatch hands
 * no skill to a run, so the caller records them once the dispatch gate
 * passes. Each turn of the message, continuations included, loads the same
 * skills again; the message names the use, so it counts once.
 */
export const loadRequestedSkillsPrompt = async ({
  activeSkillContext,
  messages,
  promptTarget,
  ...options
}: RequestedSkillsPromptOptions): Promise<
  Result<RequestedSkillsPrompt, ChatSkillLoadError>
> => {
  const latest = latestUserMessage(messages);
  const operationKey = chatSkillUseOperationKey(messages);
  const requested = await resolveRequestedSkills({
    ...options,
    activeSkill: activeSkillRead(activeSkillContext),
    messageText: messageText(latest),
  });
  return requested.map((skills) => ({
    section: promptSection("requestedSkills", (maxChars) =>
      buildRequestedSkillsSection(skills, promptTarget, maxChars),
    ),
    uses:
      operationKey === undefined
        ? []
        : messageSkillUses({
            activeSkillContext,
            loaded: skills.loaded,
            operationKey,
          }),
  }));
};

/**
 * The installed skills a message hands its run: the ones it requested and
 * the skill the chat is active in, whose instructions every turn carries.
 * Built-in skills have no row to count.
 */
const messageSkillUses = ({
  activeSkillContext,
  loaded,
  operationKey,
}: {
  activeSkillContext: ActiveChatSkillContext | null;
  loaded: readonly LoadedChatSkill[];
  operationKey: LibraryUseOperationKey;
}): LibraryUse[] => {
  const ids = new Set<SafeId<"agentSkill">>();
  for (const skill of [
    ...loaded,
    ...(activeSkillContext === null ? [] : [activeSkillContext]),
  ]) {
    if (skill.source === CHAT_SKILL_SOURCE.installed) {
      ids.add(skill.id);
    }
  }
  return [...ids].map((id) => ({ item: { kind: "skill", id }, operationKey }));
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
