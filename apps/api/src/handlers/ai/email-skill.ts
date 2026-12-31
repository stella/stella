import { Result } from "better-result";

import { SKILL_REF_HREF_PREFIX } from "@stll/api-contract/agent-skills";
import { EMAIL_SKILL_REFUSAL_CODE } from "@stll/api-contract/outlook-ai-codes";
import { readSkillRequiredTools } from "@stll/skills";

import type { SafeDb } from "@/api/db/safe-db-types";
import { resolveSkillBindingScope } from "@/api/lib/agent-skills/binding";
import { offerSkillsToModel } from "@/api/lib/agent-skills/invocation";
import { resolveRequestedSkills } from "@/api/lib/agent-skills/requested-skills";
import {
  ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS,
  CHAT_SKILL_SOURCE,
  type ChatSkillLoadError,
  listAvailableChatSkillMetadata,
  type LoadedChatSkill,
} from "@/api/lib/agent-skills/skills";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  freshLibraryUseOperationKey,
  recordLibraryUsesAfterCommit,
} from "@/api/lib/templates/library-usage/record";

import { emailSelectionId, emailSkillNeed } from "./email-skills";

const unavailableSkill = () =>
  new HandlerError({
    status: 404,
    code: EMAIL_SKILL_REFUSAL_CODE.notFound,
    message: "This skill is no longer available. Choose another one.",
  });

type EmailSkillCaller = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

type LoadEmailSkillOptions = EmailSkillCaller & {
  recordAuditEvent: AuditRecorder;
  /** The skill the person picked, or none. */
  selectionId: string | undefined;
  /** The matter the pane shows, already checked as accessible. */
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * The skill a person picked for an email, through the load path of a skill
 * picked in the chat, audit included. One that needs more than this one
 * answer is refused before any model is asked: it would run half.
 */
export const loadEmailSkill = async ({
  organizationId,
  recordAuditEvent,
  safeDb,
  selectionId,
  userId,
  workspaceId,
}: LoadEmailSkillOptions): Promise<
  Result<LoadedChatSkill | null, ChatSkillLoadError | HandlerError<404 | 422>>
> => {
  if (selectionId === undefined) {
    return Result.ok(null);
  }
  const bindingScope = await resolveSkillBindingScope({
    homeWorkspaceId: workspaceId,
    otherWorkspaceIds: [],
    safeDb,
  });
  if (Result.isError(bindingScope)) {
    return Result.err(bindingScope.error);
  }
  const caller = {
    bindingScope: bindingScope.value,
    organizationId,
    safeDb,
    userId,
  };
  const available = await listAvailableChatSkillMetadata(caller);
  if (Result.isError(available)) {
    return Result.err(available.error);
  }
  const scope = { organizationId, userId, workspaceId };
  const entry = available.value.find(
    (candidate) => emailSelectionId(candidate, scope) === selectionId,
  );
  if (!entry) {
    return Result.err(unavailableSkill());
  }
  const slug = entry.name;
  const requested = await resolveRequestedSkills({
    ...caller,
    catalog: offerSkillsToModel({
      invokedSkillNames: new Set([slug]),
      skills: available.value,
    }),
    messageText: `[skill](${SKILL_REF_HREF_PREFIX}${slug})`,
    recordAuditEvent,
  });
  if (Result.isError(requested)) {
    return Result.err(requested.error);
  }
  const skill = requested.value.loaded.at(0);
  if (!skill || emailSelectionId(skill, scope) !== selectionId) {
    return Result.err(unavailableSkill());
  }
  const need = emailSkillNeed({
    requiresTools: readSkillRequiredTools(skill.metadata).length > 0,
    readsMore:
      skill.resources.length > 0 ||
      skill.body.length > ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS,
  });
  if (need !== null) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: EMAIL_SKILL_REFUSAL_CODE.needsChat,
        message: "This skill needs the chat. Open it in stella.",
      }),
    );
  }
  return Result.ok(skill);
};

/** Counts the answer as a use of the skill; a built-in has no row to count. */
export const recordEmailSkillUse = async ({
  skill,
  ...caller
}: EmailSkillCaller & { skill: LoadedChatSkill | null }): Promise<
  Result<void, never>
> => {
  if (skill?.source !== CHAT_SKILL_SOURCE.installed) {
    return Result.ok(undefined);
  }
  await recordLibraryUsesAfterCommit({
    ...caller,
    uses: [
      {
        item: { kind: "skill", id: skill.id },
        operationKey: freshLibraryUseOperationKey("email-answer"),
      },
    ],
  });
  return Result.ok(undefined);
};
