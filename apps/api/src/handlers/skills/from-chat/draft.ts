import { panic, Result } from "better-result";
import * as v from "valibot";

import { SKILL_FROM_CHAT_REFUSAL_CODE } from "@stll/api-contract";
import type { OwnedResult } from "@stll/api-contract/ai-execution";

import type { SafeDb } from "@/api/db/safe-db-types";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import {
  assertChatThreadScopeMatches,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import { buildRecapTranscript } from "@/api/handlers/chat/thread-recap-transcript";
import { loadRecapMessageWindow } from "@/api/handlers/chat/thread-recap-window";
import { findSkillDraftNames } from "@/api/lib/agent-skills/draft-names";
import {
  parseSkillDraft,
  skillDraftTexts,
} from "@/api/lib/agent-skills/draft-package";
import {
  aiGenerationSchema,
  buildSkillDraftPrompt,
} from "@/api/lib/agent-skills/draft-prompt";
import { type OrgAIConfig, resolveCaching } from "@/api/lib/ai-config";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerObjectDeps,
  generateCustomerObject,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import {
  aiWorkSettings,
  requireMemberAIAccess,
} from "@/api/lib/ai-execution/member-ai-access";
import {
  generateArtefact,
  readUnsourcedArtefact,
} from "@/api/lib/ai-generation/provenance";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerUsage,
  configuredModelAdmission,
  createSafeRootHandler,
  ownedActionMetering,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ReadableStoredChat,
  THREAD_STORED_CONTENT_SEND_MODE,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter } from "@/api/lib/usage/usage-attribution";

const INTENT_MAX_CHARS = 2000;
/** Room for the method of a long chat; the recap reads far less. */
const SOURCE_TRANSCRIPT_MAX_CHARS = 24_000;
const GENERATION_TIMEOUT_MS = 90_000;
const GENERATION_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_INTENT =
  "Make a reusable skill from the work done in this chat, so the same kind of task goes the same way next time.";

const fromChatBodySchema = v.object({
  threadId: resourceIdSchema("chatThread"),
  workspaceId: v.optional(resourceIdSchema("workspace")),
  intent: v.optional(
    v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(INTENT_MAX_CHARS)),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "skills.draft-from-chat" },
  permissions: { agentSkill: ["create"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  // A read: the draft comes back for review and nothing is stored, like a
  // proposed answer edit. `skills.save-draft` is the write.
  access: "read",
  mcp: { type: "internal", reason: "assistant_chat" },
  body: fromChatBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Drafts a skill from a chat the caller owns and stores nothing; writes only its own usage rows, with no cross-row invariant.",
  },
} satisfies HandlerConfig;

const anonymizedChat = () =>
  new HandlerError({
    status: 409,
    code: SKILL_FROM_CHAT_REFUSAL_CODE.anonymizedThread,
    message: "A skill cannot be drafted from an anonymized chat yet",
  });

const generationFailed = (cause: unknown) =>
  new HandlerError({
    status: 502,
    code: "upstream_unavailable",
    message: "Could not draft a skill from this chat. Please try again.",
    cause,
  });

/** The chat's draft goes back for review and is never stored as generated. */
const GENERATOR = "apps/api/src/handlers/skills/from-chat/draft.ts";

/**
 * Draft a skill from one of the caller's own chats. The chat is read as the
 * recap reads it and the model learns its method: the steps, structure,
 * sources and the corrections the lawyer made. Nothing is stored: the draft
 * comes back with the names of people and organizations it holds, for the
 * lawyer to approve or replace before `skills.save-draft` stores it.
 */
/** Where a draft is written: the member's computer or the cloud. */
type DraftCompletionDeps = (
  safeDb: SafeDb,
) => CustomerCompletionDeps &
  Partial<Pick<CustomerObjectDeps, "generateObject">>;

type OwnedDraftOptions = Parameters<
  typeof generateCustomerObject<typeof aiGenerationSchema>
>[0];

/** The draft's usage metering and analytics, billed at the flex tier. */
const draftAnalytics = ({
  organizationId,
  safeDb,
  userId,
  workspaceId,
  orgAIConfig,
  modelTier,
}: {
  orgAIConfig: OrgAIConfig | null;
  modelTier: ReturnType<typeof configuredModelAdmission>["modelTier"];
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}) =>
  createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "chat",
      organizationId,
      safeDb,
      serviceTier: "flex",
      userId,
      workspaceId: workspaceId ?? noMatter("unscoped_chat"),
    },
    feature: "skills.from_chat",
    modelTask: "short-text",
    orgAIConfig,
    modelTier,
    properties: { organization_id: organizationId },
    traceId: Bun.randomUUIDv7(),
  });

/**
 * The draft as an unsourced artefact, written where the owner sends it, and
 * where that was.
 */
const generateOwnedDraft = async (
  options: OwnedDraftOptions,
  completion: ReturnType<DraftCompletionDeps>,
) => {
  const ran: { execution: AIExecutionRecord | null } = { execution: null };
  // The chat was refused before this if it holds a withdrawn copy; the
  // member saves the reviewed draft as a skill they author.
  const artefact = await generateArtefact({
    generator: GENERATOR,
    sources: { decisionIds: [], inputs: [] },
    generate: async () => {
      const answered = await generateCustomerObject(options, {
        generateObject: async (cloud) =>
          await generateTanStackObjectForTask(cloud),
        ...completion,
      });
      ran.execution = answered.execution;
      return answered.object;
    },
  });
  // A written draft always says where it was written.
  return artefact.map((value) => ({
    value,
    ranOn: ranOnOf(
      ran.execution ?? panic("A written draft has no execution record"),
    ),
  }));
};

const buildDraftPromptOptions = ({
  body,
  modelAdmission,
  orgAISettings,
  organizationId,
  storedChat,
  transcript,
  userId,
  workspaceId,
  aiAnalytics,
}: {
  body: v.InferOutput<typeof fromChatBodySchema>;
  modelAdmission: Parameters<
    typeof configuredModelAdmission
  >[0]["modelAdmission"];
  orgAISettings: ReturnType<typeof aiWorkSettings>;
  organizationId: SafeId<"organization">;
  storedChat: ReadableStoredChat;
  transcript: string;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  aiAnalytics: ReturnType<typeof draftAnalytics>;
}): OwnedDraftOptions => ({
  userId,
  dataClass: "customer",
  admission: configuredModelAdmission({ modelAdmission }),
  deadlineMs: GENERATION_TIMEOUT_MS,
  maxOutputTokens: GENERATION_MAX_OUTPUT_TOKENS,
  task: "short-text",
  serviceTier: "flex",
  orgAIConfig: orgAISettings.orgAIConfig,
  orgAIConfigStatus: orgAISettings.orgAIConfigStatus,
  storedChat,
  managedAIResidency: orgAISettings.managedAIResidency,
  organizationId,
  tenantWorkspaceIds: workspaceId === null ? [] : [workspaceId],
  analytics: aiAnalytics,
  caching: resolveCaching({
    promptCachingEnabled: orgAISettings.promptCachingEnabled,
    task: "short-text",
    scopeKey: `${organizationId}:skills:from-chat`,
  }),
  outputSchema: aiGenerationSchema,
  prompt: buildSkillDraftPrompt({
    intent: body.intent ?? DEFAULT_INTENT,
    sourceTranscript: transcript,
  }),
});

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createDraftSkillFromChat = (
  completionDeps: DraftCompletionDeps = customerCompletionDeps,
) =>
  createSafeRootHandler(config, async function* (ctx) {
    const {
      body,
      getWorkspaceAccess,
      modelAdmission,
      safeDb,
      scopedDb,
      session,
      user,
      getOrgAISettings,
    } = ctx;
    const orgAISettings = aiWorkSettings(await getOrgAISettings());
    const { orgAIConfig, orgAIConfigStatus } = orgAISettings;

    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId: body.workspaceId,
    });
    const thread = yield* Result.await(
      safeDb((tx) =>
        tx.query.chatThreads.findFirst({
          where: { id: { eq: body.threadId }, userId: { eq: user.id } },
          columns: {
            usedAnonymization: true,
            workspaceId: true,
          },
        }),
      ),
    );
    if (!thread) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: SKILL_FROM_CHAT_REFUSAL_CODE.threadNotFound,
          message: "Chat thread not found",
        }),
      );
    }
    const workspaceId = thread.workspaceId ?? null;
    yield* assertChatThreadScopeMatches({
      persistedWorkspaceId: workspaceId,
      scope,
    });

    if (thread.usedAnonymization) {
      return Result.err(anonymizedChat());
    }

    const window = yield* Result.await(
      loadRecapMessageWindow({
        safeDb,
        threadId: body.threadId,
        userId: user.id,
      }),
    );
    if (window.sendMode === THREAD_STORED_CONTENT_SEND_MODE.anonymized) {
      return Result.err(anonymizedChat());
    }
    if (window.withdrawnMarker !== null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_FROM_CHAT_REFUSAL_CODE.withdrawn,
          message: "This chat's content was withdrawn",
        }),
      );
    }
    const transcript = buildRecapTranscript(
      window.messages.map((row) => {
        const message = chatMessageFromPersisted(row);
        return { role: message.role, parts: message.parts };
      }),
      SOURCE_TRANSCRIPT_MAX_CHARS,
    );
    if (!transcript) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: SKILL_FROM_CHAT_REFUSAL_CODE.emptyThread,
          message: "This chat has nothing to draft a skill from yet",
        }),
      );
    }

    yield* Result.await(
      requireMemberAIAccess({
        organizationId: session.activeOrganizationId,
        orgAIConfigStatus,
        safeDb,
        userId: user.id,
      }),
    );
    const authorization = yield* Result.await(
      authorizeHandlerUsage({
        metering: ownedActionMetering({
          metering: {
            actionType: "chat",
            serviceTier: "flex",
            modelTask: "short-text",
          },
          ...orgAISettings,
          storedChat: window.sendMode,
        }),
        organizationId: session.activeOrganizationId,
        orgAIConfig,
        orgAIConfigStatus,
        workspaceId,
        userId: user.id,
        safeDb,
        ctx,
      }),
    );

    const aiAnalytics = draftAnalytics({
      organizationId: session.activeOrganizationId,
      safeDb,
      userId: user.id,
      workspaceId,
      orgAIConfig,
      modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
    });
    const generation = await authorization.execute(
      async () =>
        await Result.tryPromise({
          try: async () =>
            await generateOwnedDraft(
              buildDraftPromptOptions({
                body,
                modelAdmission,
                orgAISettings,
                organizationId: session.activeOrganizationId,
                storedChat: window.sendMode,
                transcript,
                userId: user.id,
                workspaceId,
                aiAnalytics,
              }),
              completionDeps(safeDb),
            ),
          catch: (cause) => {
            aiAnalytics.captureError(cause);
            return cause instanceof ActionUnavailableError
              ? cause
              : generationFailed(cause);
          },
        }),
    );
    if (Result.isError(generation)) {
      return Result.err(generation.error);
    }
    const generated = generation.value
      .map(({ value, ranOn }) => ({
        raw: readUnsourcedArtefact(value),
        ranOn,
      }))
      .mapError(generationFailed);
    if (Result.isError(generated)) {
      return Result.err(generated.error);
    }
    const { raw, ranOn } = generated.value;

    const { draft, parsed } = parseSkillDraft(raw);
    if (parsed.isErr()) {
      return Result.err(
        new HandlerError({
          status: 502,
          code: "upstream_unavailable",
          message: "The draft was not a valid skill. Please try again.",
          cause: parsed.error,
        }),
      );
    }
    const names = yield* Result.await(
      findSkillDraftNames({
        organizationId: session.activeOrganizationId,
        scopedDb,
        texts: skillDraftTexts(draft),
        workspaceId,
      }),
    );
    const answer: OwnedResult<{ draft: typeof draft; names: typeof names }> = {
      draft,
      names,
      ranOn,
    };
    return Result.ok(answer);
  });

export default createDraftSkillFromChat();
