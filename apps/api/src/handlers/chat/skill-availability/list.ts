import { panic, Result } from "better-result";
import { and, eq, or } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_EDIT_APPLY_MODE,
  CHAT_SKILL_DOCUMENT,
  type ChatEditApplyMode,
  DEFAULT_CHAT_EDIT_APPLY_MODE,
} from "@stll/api-contract";
import { workspaceIsVisible } from "@stll/api-contract/workspace-status";
import { listSkillMetadata } from "@stll/skills";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { AGENT_SKILL_SCOPES, agentSkills } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUTOMATIC_EDIT_BINDING,
  bindAutomaticEdit,
} from "@/api/handlers/chat/bind-active-file";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import {
  CHAT_SKILL_AVAILABILITY_STATUS,
  type ChatSkillAvailability,
  type ChatSkillContext,
  loadOrgSkillAvailabilityData,
  type OrgSkillAvailabilityData,
  resolveCallerChatSkillAvailability,
  skillAvailabilityLoadError,
} from "@/api/handlers/chat/skill-availability/offered-tools";
import {
  NO_SKILL_BINDING_SCOPE,
  readSkillBindingScope,
} from "@/api/lib/agent-skills/binding";
import {
  boundSkillCatalog,
  promptSkillCatalog,
} from "@/api/lib/agent-skills/prompt-skill-catalog";
import { anySkillRequiresTools } from "@/api/lib/agent-skills/required-tools";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readBounded } from "@/api/lib/db/read-bounded";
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
    promptCatalog: v.optional(v.picklist(["caller", "team"])),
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
    threadId: v.optional(resourceIdSchema("chatThread")),
  }),
} satisfies HandlerConfig;

const VISIBLE_SKILLS_MAX =
  LIMITS.agentSkillsPerUser + LIMITS.agentSkillsTeamPerOrganization;

const badRequest = (message: string) =>
  Result.err(new HandlerError({ status: 400, message }));

const formatAvailabilityResponse = (
  availability: ReadonlyMap<string, ChatSkillAvailability>,
) => {
  const decisions = [...availability];
  return {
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
  };
};

/**
 * The caller's skills chat cannot offer, each with the tools it lacks.
 * Chat decides this, not the skill listing: the tool set it is decided over
 * is chat's own. `unavailable` lists the skills no chat of the caller can
 * run; the composer menus leave them out and the tools page says why. With
 * the composer's chat given, `unavailableHere` lists the skills that chat
 * cannot run although another could, with what it would have to change.
 */
type BindOpenedFileOptions = {
  editApplyMode: ChatEditApplyMode;
  entityId: SafeId<"entity">;
  fileFieldId: SafeId<"field"> | undefined;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace"> | null;
};

/** The file a composer has open, bound as a send from it binds the file. */
const bindOpenedFile = async ({
  editApplyMode,
  entityId,
  fileFieldId,
  safeDb,
  workspaceId,
}: BindOpenedFileOptions): Promise<
  Result<ChatSkillContext["activeFile"], SafeDbError>
> => {
  // The composer opens only files whose edits it can show.
  const opened = {
    entityId,
    ...(fileFieldId === undefined ? {} : { fileFieldId }),
    supportsDocxEdits: true,
  };
  const binding = await bindAutomaticEdit({
    file: opened,
    editApplyMode,
    safeDb,
    workspaceId,
  });
  return binding.map((bound) => {
    switch (bound.type) {
      case AUTOMATIC_EDIT_BINDING.notAsked: {
        return opened;
      }
      case AUTOMATIC_EDIT_BINDING.bound: {
        return { ...opened, currentVersionId: bound.currentVersionId };
      }
      case AUTOMATIC_EDIT_BINDING.sessionOpen: {
        return { ...opened, supportsDocxEdits: false };
      }
      case AUTOMATIC_EDIT_BINDING.withheld: {
        return {
          entityId,
          fileFieldId: bound.fileFieldId,
          supportsDocxEdits: false,
        };
      }
      default: {
        bound satisfies never;
        return panic("Unknown automatic edit binding");
      }
    }
  });
};

type ReadCatalogOptions = {
  home: SafeId<"workspace"> | null;
  threadId: SafeId<"chatThread"> | undefined;
  contextMatterIds: readonly SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const readCatalog = async (
  tx: Transaction,
  {
    home,
    threadId,
    contextMatterIds,
    organizationId,
    userId,
  }: ReadCatalogOptions,
) => {
  const thread =
    home !== null && threadId !== undefined
      ? await tx.query.chatThreads.findFirst({
          where: {
            id: { eq: threadId },
            workspaceId: { eq: home },
            organizationId: { eq: organizationId },
            userId: { eq: userId },
          },
          columns: { dataWorkspaceIds: true },
        })
      : undefined;
  // As on send, an open file is not a second pinned matter. The
  // file check above already requires it to belong to the home.
  const binding =
    home === null
      ? NO_SKILL_BINDING_SCOPE
      : await readSkillBindingScope(
          tx,
          home,
          thread === undefined
            ? contextMatterIds
            : [...contextMatterIds, ...thread.dataWorkspaceIds],
        );
  // A truncated catalog could give a slug to the wrong skill.
  const installed = await readBounded(
    tx
      .select({
        boundClientId: agentSkills.boundClientId,
        boundWorkspaceId: agentSkills.boundWorkspaceId,
        scope: agentSkills.scope,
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
      ),
    VISIBLE_SKILLS_MAX,
  );
  if (installed.type === "overflow") {
    return panic(
      "Visible skills exceed the team and private installation limits",
    );
  }
  return { binding, installedSkills: installed.rows };
};

type PromptCatalogOptions = Pick<
  ReadCatalogOptions,
  "organizationId" | "userId"
> & {
  home: SafeId<"workspace"> | null;
  promptCatalog: NonNullable<
    v.InferOutput<typeof config.body>["promptCatalog"]
  >;
  safeDb: SafeDb;
  builtIn: ReturnType<typeof listSkillMetadata>;
};

const readPromptCatalog = async ({
  home,
  promptCatalog,
  safeDb,
  builtIn,
  organizationId,
  userId,
}: PromptCatalogOptions) =>
  await safeDb(async (tx) => {
    const { binding, installedSkills } = await readCatalog(tx, {
      home,
      threadId: undefined,
      contextMatterIds: [],
      organizationId,
      userId,
    });
    const rows = promptSkillCatalog({
      catalog: promptCatalog,
      binding,
      installed: installedSkills,
      builtIn,
    });
    return {
      ...formatAvailabilityResponse(new Map()),
      catalogIds: rows.map((row) => row.id),
      outsideBinding: [],
    };
  });

const validateRequest = (body: v.InferOutput<typeof config.body>) => {
  if (body.promptCatalog !== undefined) {
    if (
      Object.keys(body).some(
        (key) => key !== "promptCatalog" && key !== "workspaceId",
      )
    ) {
      return "Prompt catalogs do not take chat settings";
    }
    return undefined;
  }
  const switches = [body.anonymized, body.browserExtension, body.webSearch];
  // Any field names the composer's chat; none asks about the widest.
  const asksAboutChat = Object.keys(body).length > 0;
  if (asksAboutChat && switches.includes(undefined)) {
    return "anonymized, browserExtension and webSearch go together";
  }
  const opensFile = body.document === CHAT_SKILL_DOCUMENT.file;
  if (opensFile !== (body.documentId !== undefined)) {
    return "documentId goes with document=file, and only with it";
  }
  if (!opensFile && body.fileFieldId !== undefined) {
    return "fileFieldId goes with document=file only";
  }

  return undefined;
};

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
      getAccessibleWorkspaces,
      getWorkspaceAccess,
      memberRole,
      body,
      safeDb,
      scopedDb,
      session,
      user,
    }) {
      const invalid = validateRequest(body);
      if (invalid !== undefined) {
        return badRequest(invalid);
      }
      const asksAboutChat = Object.keys(body).length > 0;
      const { contextMatterIds = [], documentId } = body;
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
        const { promptCatalog } = body;
        if (promptCatalog !== undefined) {
          if ((promptCatalog === "team") !== (workspaceId !== null)) {
            return badRequest("Only a team property prompt takes a matter");
          }
          return await readPromptCatalog({
            home: workspaceId,
            promptCatalog,
            safeDb,
            builtIn: listBuiltInSkills(),
            organizationId: session.activeOrganizationId,
            userId: user.id,
          });
        }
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
        const editApplyMode =
          body.editApplyMode ?? DEFAULT_CHAT_EDIT_APPLY_MODE;
        let activeFile: ChatSkillContext["activeFile"];
        if (documentId !== undefined) {
          const file = yield* Result.await(
            safeDb((tx) =>
              tx.query.entities.findFirst({
                where: { id: { eq: documentId } },
                columns: { workspaceId: true },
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
          activeFile = yield* Result.await(
            bindOpenedFile({
              editApplyMode,
              entityId: documentId,
              fileFieldId: body.fileFieldId,
              safeDb,
              workspaceId,
            }),
          );
        }
        chatContext = {
          activeFile,
          anonymized: body.anonymized === true,
          browserExtension: body.browserExtension === true,
          contextMatterIds,
          document: body.document ?? null,
          editApplyMode,
          webSearch: body.webSearch === true,
          workspaceId,
        };
      }

      const home = chatContext?.workspaceId ?? null;
      const builtInSkills = listBuiltInSkills();
      const workspacesPromise =
        prefetchedWorkspaces === undefined &&
        anySkillRequiresTools(
          builtInSkills.map(({ metadata }) => ({ metadata: metadata ?? null })),
        )
          ? Result.tryPromise({
              try: async () => await getAccessibleWorkspaces(),
              catch: skillAvailabilityLoadError,
            })
          : undefined;
      const orgLoad = yield* Result.await(
        safeDb(async (tx) => {
          const { binding, installedSkills } = await readCatalog(tx, {
            home,
            threadId: body.threadId,
            contextMatterIds,
            organizationId: session.activeOrganizationId,
            userId: user.id,
          });
          const catalog = boundSkillCatalog({
            binding,
            builtIn: builtInSkills,
            installed: installedSkills,
            catalog: "caller",
          });
          // Decide every installed row for the tools page, even those outside this chat.
          const builtIn = catalog.builtIn.map(({ name, metadata }) => ({
            id: name,
            metadata: metadata ?? null,
          }));
          const skills = [...installedSkills, ...builtIn];
          // A page sorted by display name may be missing the winner for a slug.
          const catalogIds = [...catalog.installed, ...builtIn].map(
            (row) => row.id,
          );
          const prefetchedOrgData: OrgSkillAvailabilityData | undefined =
            anySkillRequiresTools(skills)
              ? await loadOrgSkillAvailabilityData(tx, {
                  loadWebSearchProviders,
                  organizationId: session.activeOrganizationId,
                })
              : undefined;
          return {
            skills,
            prefetchedOrgData,
            outsideBinding: catalog.outsideBinding,
            catalogIds,
          };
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

      return Result.ok({
        ...formatAvailabilityResponse(availability),
        outsideBinding: orgLoad.outsideBinding,
        catalogIds: orgLoad.catalogIds,
      });
    },
  );

const listUnavailableChatSkills = createListUnavailableChatSkills({
  loadWebSearchProviders: loadWebSearchProvidersForOrg,
});

export default listUnavailableChatSkills;
