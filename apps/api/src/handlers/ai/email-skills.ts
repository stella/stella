import { Result } from "better-result";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  OUTLOOK_AI_SKILL_NEED,
  type OutlookAISkill,
  type OutlookAISkillsResponse,
} from "@stll/api-contract/outlook-ai";
import {
  compareSkillMenuPosition,
  joinSkillMenu,
} from "@stll/api-contract/skill-menu";
import { sha256Hex } from "@stll/sha256/bun";
import { listSkillResources } from "@stll/skills";

import { agentSkillResources } from "@/api/db/schema";
import { resolveEmailWorkspace } from "@/api/handlers/ai/email-workspace";
import { resolveSkillBindingScope } from "@/api/lib/agent-skills/binding";
import {
  type AvailableChatSkill,
  CHAT_SKILL_SOURCE,
  type ChatSkillChoice,
  listChatSkillChoices,
  type LoadedChatSkill,
} from "@/api/lib/agent-skills/skills";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "read",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Returns skill names and descriptions, never their instructions.",
  },
  permissions: { chat: ["create"], workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  // The Outlook add-in's skill menu; agents find skills through their own
  // tools.
  mcp: { type: "internal", reason: "native_tool_ui" },
  /** The matter the pane shows: skills bound to it or its client join in. */
  query: v.object({
    workspaceId: v.optional(resourceIdSchema("workspace")),
    purpose: v.optional(v.literal("chat")),
  }),
  aggregateMutation: {
    type: "independent",
    reason: "Reads which skills the caller can use; writes nothing.",
  },
} satisfies HandlerConfig;

/**
 * What a skill needs beyond the one answer an email request gets: tools
 * first, since a skill with tools stays out of reach whatever it reads.
 */
export const emailSkillNeed = ({
  requiresTools,
  readsMore,
}: {
  requiresTools: boolean;
  /** It has files, or more instructions than one request carries. */
  readsMore: boolean;
}): OutlookAISkill["needs"] => {
  if (requiresTools) {
    return OUTLOOK_AI_SKILL_NEED.tools;
  }
  return readsMore ? OUTLOOK_AI_SKILL_NEED.files : null;
};

type SelectionScope = {
  organizationId: string;
  userId: string;
  workspaceId: string | null;
};

/** The skills in the order of the chat's own menu. */
export const toEmailSkills = (
  skills: readonly ChatSkillChoice[],
  readingMore: ReadonlySet<string>,
  selection: SelectionScope,
): OutlookAISkill[] => {
  const builtIn: OutlookAISkill[] = [];
  const installed: Extract<ChatSkillChoice, { source: "installed" }>[] = [];
  for (const skill of skills) {
    if (skill.source === CHAT_SKILL_SOURCE.installed) {
      installed.push(skill);
    } else {
      builtIn.push(
        toEmailSkill(
          skill,
          listSkillResources(skill.name).length > 0,
          selection,
        ),
      );
    }
  }
  const ordered = installed
    .map((skill) => ({
      id: skill.id,
      scope: skill.scope,
      skill,
      slug: skill.name,
    }))
    .toSorted(compareSkillMenuPosition)
    .map(({ skill }) => ({
      entry: toEmailSkill(
        skill,
        skill.long || readingMore.has(skill.id),
        selection,
      ),
      hasCommand: skill.command !== null,
    }));
  return joinSkillMenu({
    builtIn,
    installed: ordered.flatMap(({ entry, hasCommand }) =>
      hasCommand ? [] : [entry],
    ),
    withCommand: ordered.flatMap(({ entry, hasCommand }) =>
      hasCommand ? [entry] : [],
    ),
  });
};

export const emailSelectionId = (
  skill: ChatSkillChoice | AvailableChatSkill | LoadedChatSkill,
  { organizationId, userId, workspaceId }: SelectionScope,
) =>
  sha256Hex(
    JSON.stringify([
      organizationId,
      userId,
      workspaceId,
      skill.source,
      skill.source === CHAT_SKILL_SOURCE.installed ? skill.id : skill.name,
    ]),
  );

const toEmailSkill = (
  skill: ChatSkillChoice,
  readsMore: boolean,
  { organizationId, userId, workspaceId }: SelectionScope,
): OutlookAISkill => ({
  // The chat matches this only against its own freshly authorized menu.
  // Scope the id even for built-ins, which are the same in every firm.
  chat: {
    id: emailSelectionId(skill, { organizationId, userId, workspaceId }),
    workspaceId,
  },
  icon: skill.source === CHAT_SKILL_SOURCE.installed ? skill.icon : undefined,
  installedId: skill.source === CHAT_SKILL_SOURCE.installed ? skill.id : null,
  description: skill.description,
  name: skill.displayName,
  needs: emailSkillNeed({ requiresTools: skill.requiresTools, readsMore }),
  slug: skill.name,
});

/**
 * The skills the caller may use on an email, from the chat's own catalog and
 * with the matter access a send has. Each says whether it can run here.
 */
const listEmailSkills = createSafeRootHandler(
  config,
  async function* ({ getWorkspaceAccess, query, safeDb, session, user }) {
    const workspaceId = yield* resolveEmailWorkspace(
      query,
      getWorkspaceAccess,
      query.purpose,
    );
    const bindingScope = yield* Result.await(
      resolveSkillBindingScope({
        homeWorkspaceId: workspaceId,
        otherWorkspaceIds: [],
        safeDb,
      }),
    );
    const skills = yield* Result.await(
      listChatSkillChoices({
        bindingScope,
        forActiveSkill: query.purpose === "chat",
        organizationId: session.activeOrganizationId,
        safeDb,
        userId: user.id,
      }),
    );
    const installedIds = skills.flatMap((skill) =>
      skill.source === CHAT_SKILL_SOURCE.installed ? [skill.id] : [],
    );
    const withFiles =
      installedIds.length === 0
        ? []
        : yield* Result.await(
            safeDb(
              async (tx) =>
                await tx
                  .selectDistinct({ id: agentSkillResources.skillId })
                  .from(agentSkillResources)
                  .where(inArray(agentSkillResources.skillId, installedIds))
                  .limit(installedIds.length),
            ),
          );
    return Result.ok({
      skills: toEmailSkills(skills, new Set(withFiles.map(({ id }) => id)), {
        organizationId: session.activeOrganizationId,
        userId: user.id,
        workspaceId,
      }),
    } satisfies OutlookAISkillsResponse);
  },
);

export default listEmailSkills;
