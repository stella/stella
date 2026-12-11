import { Result } from "better-result";
import { and, eq, or } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_EDIT_APPLY_MODE,
  CHAT_SKILL_DOCUMENT,
  DEFAULT_CHAT_EDIT_APPLY_MODE,
} from "@stll/api-contract";
import { workspaceIsVisible } from "@stll/api-contract/workspace-status";
import { listSkillMetadata } from "@stll/skills";

import type { SafeDb } from "@/api/db/safe-db-types";
import { AGENT_SKILL_SCOPES, agentSkills } from "@/api/db/schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import {
  CHAT_SKILL_AVAILABILITY_STATUS,
  type ChatSkillContext,
  loadOrgSkillAvailabilityData,
  type OrgSkillAvailabilityData,
  resolveCallerChatSkillAvailability,
} from "@/api/handlers/chat/skill-availability/offered-tools";
import { anySkillRequiresTools } from "@/api/lib/agent-skills/required-tools";
import { resolvesToBuiltInSkill } from "@/api/lib/agent-skills/skills";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { loadWebSearchProvidersForOrg } from "@/api/lib/web-search/load-org-keys";

const config = {
  effect: "read",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Returns skill availability metadata rather than stored packages.",
  },
  // The composer menus read this beside the skill list; it names skill ids
  // and tool names only.
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  aggregateMutation: {
    type: "independent",
    reason: "Reads which chat skills the caller can use; writes nothing.",
  },
  /**
   * The composer's chat, to decide over instead of the widest chat the
   * caller could open: the same inputs a send from it carries. Either none
   * of the three switches is given, or all are. The client picks which chat
   * is evaluated; access to its matter and open file is checked here. A
   * chat draws on up to hundreds of matters, more ids than a URL carries,
   * so the request is a POST with the chat in its body.
   */
  body: v.object({
    anonymized: v.optional(v.boolean()),
    browserExtension: v.optional(v.boolean()),
    contextMatterIds: v.optional(
      v.pipe(
        v.array(resourceIdSchema("workspace")),
        v.maxLength(LIMITS.workspacesCount),
      ),
    ),
    document: v.optional(
      v.union([
        v.literal(CHAT_SKILL_DOCUMENT.file),
        v.literal(CHAT_SKILL_DOCUMENT.draft),
        v.literal(CHAT_SKILL_DOCUMENT.template),
      ]),
    ),
    documentId: v.optional(resourceIdSchema("entity")),
    editApplyMode: v.optional(
      v.union([
        v.literal(CHAT_EDIT_APPLY_MODE.manual),
        v.literal(CHAT_EDIT_APPLY_MODE.auto),
      ]),
    ),
    fileFieldId: v.optional(resourceIdSchema("field")),
    webSearch: v.optional(v.boolean()),
    workspaceId: v.optional(resourceIdSchema("workspace")),
  }),
} satisfies HandlerConfig;

const VISIBLE_SKILLS_MAX =
  LIMITS.agentSkillsPerUser + LIMITS.agentSkillsTeamPerOrganization;

const badRequest = (message: string) =>
  Result.err(new HandlerError({ status: 400, message }));

type LoadVisibleSkillsAndOrgDataOptions = {
  builtInSkills: ReturnType<typeof listSkillMetadata>;
  loadWebSearchProviders: typeof loadWebSearchProvidersForOrg;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

const loadVisibleSkillsAndOrgData = async ({
  builtInSkills,
  loadWebSearchProviders,
  organizationId,
  safeDb,
  userId,
}: LoadVisibleSkillsAndOrgDataOptions) =>
  await safeDb(async (tx) => {
    const installedSkills = await tx
      .select({
        enabled: agentSkills.enabled,
        id: agentSkills.id,
        metadata: agentSkills.metadata,
        slug: agentSkills.slug,
      })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, organizationId),
          or(
            eq(agentSkills.scope, AGENT_SKILL_SCOPES[0]), // "team"
            eq(agentSkills.userId, userId),
          ),
        ),
      )
      .limit(VISIBLE_SKILLS_MAX);
    // A built-in is decided under its slug, the id the skill list gives
    // it, unless an enabled row with that slug shadows it.
    const enabledInstalledSlugs = new Set(
      installedSkills.flatMap(({ enabled, slug }) => (enabled ? [slug] : [])),
    );
    const skills = [
      ...installedSkills,
      ...builtInSkills.flatMap(({ metadata, name }) =>
        resolvesToBuiltInSkill(name, enabledInstalledSlugs)
          ? [{ id: name, metadata: metadata ?? null }]
          : [],
      ),
    ];
    const prefetchedOrgData: OrgSkillAvailabilityData | undefined =
      anySkillRequiresTools(skills)
        ? await loadOrgSkillAvailabilityData(tx, {
            loadWebSearchProviders,
            organizationId,
          })
        : undefined;
    return { skills, prefetchedOrgData };
  });

/**
 * The caller's skills chat cannot offer, each with the tools it lacks.
 * Chat decides this, not the skill listing: the tool set it is decided over
 * is chat's own. `unavailable` lists the skills no chat of the caller can
 * run; the composer menus leave them out and the tools page says why. With
 * the composer's chat given, `unavailableHere` lists the skills that chat
 * cannot run although another could, with what it would have to change.
 */
export const createListUnavailableChatSkills = ({
  listBuiltInSkills = listSkillMetadata,
  loadWebSearchProviders,
}: {
  /** The shipped skills; a test swaps in declarations chat cannot meet. */
  listBuiltInSkills?: typeof listSkillMetadata;
  loadWebSearchProviders: typeof loadWebSearchProvidersForOrg;
}) =>
  createSafeRootHandler(
    config,
    async function* ({
      orgAIConfigStatus,
      getAccessibleWorkspaces,
      getWorkspaceAccess,
      memberRole,
      orgAIConfig,
      managedAIResidency,
      body,
      safeDb,
      scopedDb,
      session,
      user,
    }) {
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      const switches = [body.anonymized, body.browserExtension, body.webSearch];
      // Any field names the composer's chat; none asks about the widest.
      const asksAboutChat = Object.keys(body).length > 0;
      if (asksAboutChat && switches.includes(undefined)) {
        return badRequest(
          "anonymized, browserExtension and webSearch go together",
        );
      }
      const opensFile = body.document === CHAT_SKILL_DOCUMENT.file;
      if (opensFile !== (body.documentId !== undefined)) {
        return badRequest(
          "documentId goes with document=file, and only with it",
        );
      }
      if (!opensFile && body.fileFieldId !== undefined) {
        return badRequest("fileFieldId goes with document=file only");
      }

      let chatContext: ChatSkillContext | undefined;
      let prefetchedWorkspaces: readonly AccessibleWorkspace[] | undefined;
      if (asksAboutChat) {
        const scope = yield* resolveChatScope({
          admitted: "active-or-archived",
          getWorkspaceAccess,
          workspaceId: body.workspaceId,
        });
        const workspaceId =
          scope.scope === "workspace" ? scope.workspaceId : null;
        const { contextMatterIds = [], documentId } = body;
        if (documentId !== undefined || contextMatterIds.length > 0) {
          prefetchedWorkspaces = yield* Result.await(
            Result.tryPromise(async () => await getAccessibleWorkspaces()),
          );
        }
        const usableWorkspaceIds =
          prefetchedWorkspaces === undefined
            ? new Set<string>()
            : new Set<string>(
                prefetchedWorkspaces.flatMap((workspace) =>
                  workspaceIsVisible(workspace.status) ? [workspace.id] : [],
                ),
              );
        // A send refuses pinned matters the caller cannot use; so does this.
        if (!contextMatterIds.every((id) => usableWorkspaceIds.has(id))) {
          return Result.err(
            new HandlerError({
              status: 403,
              message: "contextMatterIds includes inaccessible matter",
            }),
          );
        }
        let activeFile: ChatSkillContext["activeFile"];
        if (documentId !== undefined) {
          const file = yield* Result.await(
            safeDb((tx) =>
              tx.query.entities.findFirst({
                where: { id: { eq: documentId } },
                columns: { currentVersionId: true, workspaceId: true },
              }),
            ),
          );
          if (
            file === undefined ||
            !usableWorkspaceIds.has(file.workspaceId) ||
            (workspaceId !== null && file.workspaceId !== workspaceId)
          ) {
            return Result.err(
              new HandlerError({ status: 404, message: "Document not found" }),
            );
          }
          activeFile = {
            entityId: documentId,
            // A send binds the file's current version only inside a matter.
            ...(workspaceId === null || file.currentVersionId === null
              ? {}
              : { currentVersionId: file.currentVersionId }),
            ...(body.fileFieldId === undefined
              ? {}
              : { fileFieldId: body.fileFieldId }),
          };
        }
        chatContext = {
          activeFile,
          anonymized: body.anonymized === true,
          browserExtension: body.browserExtension === true,
          contextMatterIds,
          document: body.document ?? null,
          editApplyMode: body.editApplyMode ?? DEFAULT_CHAT_EDIT_APPLY_MODE,
          webSearch: body.webSearch === true,
          workspaceId,
        };
      }

      const builtInSkills = listBuiltInSkills();
      const workspacesPromise =
        prefetchedWorkspaces === undefined &&
        anySkillRequiresTools(
          builtInSkills.map(({ metadata }) => ({ metadata: metadata ?? null })),
        )
          ? Result.tryPromise({
              try: async () => await getAccessibleWorkspaces(),
              catch: (cause) =>
                new HandlerError({
                  status: 500,
                  message:
                    "Failed to load the chat tools that decide skill availability",
                  cause,
                }),
            })
          : undefined;
      const orgLoad = yield* Result.await(
        loadVisibleSkillsAndOrgData({
          builtInSkills,
          loadWebSearchProviders,
          organizationId: session.activeOrganizationId,
          safeDb,
          userId: user.id,
        }),
      );
      if (workspacesPromise !== undefined) {
        prefetchedWorkspaces = yield* Result.await(workspacesPromise);
      }
      const availability = yield* Result.await(
        resolveCallerChatSkillAvailability({
          chatContext,
          context: {
            getAccessibleWorkspaces,
            loadWebSearchProviders,
            memberRole,
            organizationId: session.activeOrganizationId,
            orgAIConfig,
            managedAIResidency,
            safeDb,
            scopedDb,
            userId: user.id,
            userEmail: user.email,
          },
          prefetchedOrgData: orgLoad.prefetchedOrgData,
          prefetchedWorkspaces,
          skills: orgLoad.skills,
        }),
      );

      const decisions = [...availability];
      return Result.ok({
        unavailable: decisions.flatMap(([skillId, decision]) =>
          decision.status === CHAT_SKILL_AVAILABILITY_STATUS.unavailable
            ? [{ missingTools: decision.missingTools, skillId }]
            : [],
        ),
        unavailableHere: decisions.flatMap(([skillId, decision]) =>
          decision.status === CHAT_SKILL_AVAILABILITY_STATUS.unavailableHere
            ? [
                {
                  missingTools: decision.missingTools,
                  needs: decision.needs,
                  skillId,
                },
              ]
            : [],
        ),
      });
    },
  );

const listUnavailableChatSkills = createListUnavailableChatSkills({
  loadWebSearchProviders: loadWebSearchProvidersForOrg,
});

export default listUnavailableChatSkills;
