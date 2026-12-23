import { panic, Result } from "better-result";

import type {
  SkillBlindTestContamination,
  SkillBlindTestDocumentProblem,
  SkillBlindTestRefusal,
  SkillBlindTestTooLong,
} from "@stll/api-contract/skill-blind-test";

import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  orgAIConfigStatusError,
  storedAIConfigUnreadableError,
} from "@/api/lib/ai-config-response";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerRunSize,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  blindTestModelByName,
  resolveBlindTestModel,
} from "@/api/lib/skill-blind-tests/answer-model";
import type {
  BLIND_TEST_MODEL_TASK,
  BLIND_TEST_USAGE_ACTION,
} from "@/api/lib/skill-blind-tests/contract";
import { loadBlindDocuments } from "@/api/lib/skill-blind-tests/documents";
import {
  buildChatReadMatter,
  loadBlindTestSkill,
  matterRefusal,
} from "@/api/lib/skill-blind-tests/eligibility";
import {
  blindTestFitsModels,
  estimateBlindTestUnits,
} from "@/api/lib/skill-blind-tests/estimate";
import { skillPassageFromOutcome } from "@/api/lib/skill-blind-tests/overlap";
import { insertBlindTest } from "@/api/lib/skill-blind-tests/store";
import { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";
import { formatModelRef } from "@/api/lib/tanstack-ai-models";

import { blindTestBusyError, startBlindTestJob } from "./job";
import { createSkillBlindTestBodySchema } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  // The test is queued here; its worker takes a background slot.
  actionAdmission: { type: "handler", actionKind: "skill-blind-tests.start" },
  permissions: { agentSkill: ["create"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  realtime: noResourceSetUpdates(
    "A blind test is private to its author, whose page reads its tests again after each write.",
  ),
  contentDelivery: {
    type: "none",
    reason:
      "Reads the chosen documents' stored text; returns an id or the reasons a document cannot be used, never file bytes.",
  },
  body: createSkillBlindTestBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Inserts one author-owned test; the unique index on active tests settles a concurrent start in the organization.",
  },
} satisfies HandlerConfig;

/** Everything the page can put right before a test costs anything. */
type StartOutcome =
  | { type: "started"; id: SafeId<"skillBlindTest"> }
  | { type: "refused"; reason: SkillBlindTestRefusal }
  | { type: "too_long"; what: SkillBlindTestTooLong }
  | {
      type: "documents";
      problems: {
        entityId: SafeId<"entity">;
        problem: SkillBlindTestDocumentProblem;
      }[];
    };

const refused = (reason: SkillBlindTestRefusal): StartOutcome => ({
  type: "refused",
  reason,
});

type CreateDeps = {
  readFile?: Parameters<typeof loadBlindDocuments>[0]["readFile"];
  startJob?: typeof startBlindTestJob;
  resolveTextModel?: typeof resolveTanStackTextModel;
};

/**
 * Start a blind test of a skill on one matter: the texts are frozen as they
 * stand, the model lists the outcome's points, and the test waits for the
 * author to confirm them before any answer exists.
 */
export const createStartSkillBlindTest = ({
  readFile,
  startJob = startBlindTestJob,
  resolveTextModel = resolveTanStackTextModel,
}: CreateDeps = {}) =>
  createSafeRootHandler(
    config,
    async function* ({
      body,
      getOrgAISettings,
      getWorkspaceAccess,
      modelAdmission,
      recordAuditEvent,
      request,
      safeDb,
      session,
      user,
    }) {
      const organizationId = session.activeOrganizationId;
      const { skillId } = body;
      const scope = yield* resolveChatScope({
        admitted: "active-or-archived",
        getWorkspaceAccess,
        workspaceId: body.workspaceId,
      });
      if (scope.scope === "global") {
        return panic("A blind test always names its matter");
      }
      const { workspaceId } = scope;
      const matter = { organizationId, userId: user.id, workspaceId };

      const refusal = yield* Result.await(
        safeDb(async (tx) => await matterRefusal(tx, matter)),
      );
      if (refusal !== null) {
        return Result.ok(refused(refusal));
      }
      const tested = yield* Result.await(
        loadBlindTestSkill(safeDb, { ...matter, skillId }),
      );
      if (tested.type === "refused") {
        return Result.ok(refused(tested.refusal));
      }
      const documents = yield* Result.await(
        loadBlindDocuments({
          organizationId,
          workspaceId,
          outcomeEntityId: body.outcomeEntityId,
          documentEntityIds: body.documentEntityIds,
          safeDb,
          signal: request.signal,
          ...(readFile === undefined ? {} : { readFile }),
        }),
      );
      if (documents.type === "problems") {
        return Result.ok<StartOutcome>({
          type: "documents",
          problems: documents.problems,
        });
      }
      if (documents.type === "too_long") {
        return Result.ok<StartOutcome>(documents);
      }

      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } =
        await getOrgAISettings();
      // Checked apart so the settings the model needs narrow to readable.
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }
      const accessError = orgAIConfigStatusError(orgAIConfigStatus);
      if (accessError) {
        return Result.err(accessError);
      }
      const source = {
        admission: configuredModelAdmission({ modelAdmission }),
        managedAIResidency,
        organizationId,
        orgAIConfig,
        resolveTextModel,
      };
      const model = await resolveBlindTestModel(source);
      const modelRef = formatModelRef(model);
      // The run asks for its answers by name, which can lead to other options.
      const named = await blindTestModelByName(source, modelRef);
      const planned = {
        answering: named?.model ?? model,
        comparing: model,
        documents: documents.packet.documents.map(({ text }) => text),
        outcome: documents.outcome.text,
        skill: tested.skill,
      };
      if (!blindTestFitsModels(planned)) {
        return Result.ok<StartOutcome>({ type: "too_long", what: "model" });
      }
      const estimatedUnits = estimateBlindTestUnits(planned);
      const authorization = yield* Result.await(
        authorizeHandlerRunSize({
          metering: {
            actionType: "subagent" satisfies typeof BLIND_TEST_USAGE_ACTION,
            modelTask: "chat" satisfies typeof BLIND_TEST_MODEL_TASK,
          },
          estimatedUnits,
          confirmedUnits: body.confirmedUnits,
          organizationId,
          orgAIConfig,
          workspaceId,
          userId: user.id,
          safeDb,
        }),
      );
      const skillPassage = skillPassageFromOutcome(
        documents.outcome.text,
        tested.skill.files,
      );
      return await authorization.execute(
        async () =>
          await Result.gen(async function* () {
            const id = createSafeId<"skillBlindTest">();
            const inserted = yield* Result.await(
              safeDb(async (tx) => {
                const contaminations: SkillBlindTestContamination[] = [
                  ...(skillPassage === null
                    ? []
                    : (["skill_shares_passage"] as const)),
                  ...((await buildChatReadMatter(tx, { ...matter, skillId }))
                    ? (["build_chat_read_matter"] as const)
                    : []),
                ];
                return await insertBlindTest(
                  tx,
                  {
                    id,
                    ...matter,
                    skillId,
                    skillContentHash: tested.contentHash,
                    contaminations,
                    modelRef,
                    confirmedUnits: estimatedUnits,
                    packet: documents.packet,
                    outcome: { ...documents.outcome, skillPassage },
                  },
                  recordAuditEvent,
                );
              }),
            );
            if (!inserted) {
              return Result.err(blindTestBusyError());
            }
            yield* Result.await(startJob({ id, ...matter }, { safeDb }));
            return Result.ok<StartOutcome>({ type: "started", id });
          }),
      );
    },
  );

export default createStartSkillBlindTest();
