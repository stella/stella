import { Result } from "better-result";

import { createPlaybookDefinitionHandler } from "@/api/handlers/playbooks/create-shared";
import { playbookDefinitionBodySchema } from "@/api/handlers/playbooks/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  authorizeOrganizationReplay,
  replayCheckError,
} from "@/api/lib/idempotency/organization-replay-authorization";
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import { createModelActionAdmitter } from "@/api/lib/rate-limit/model-action-admission";
import { assertPositionSourcesReadable } from "@/api/lib/workflow/playbook-positions-validation";

const config = {
  effect: "write",
  contract: "patch",
  // Deriving the questions asks a model, too long for one transaction.
  idempotency: { type: "replay", commit: "handler" },
  description:
    "Create a playbook definition in the organization from a name, an " +
    "optional description, an optional document-type scope, and its " +
    "positions. The positions are validated and the automatic questions " +
    "derived from their tier rules before storage. It starts as a draft: " +
    "approve it with playbooks.approve before runs will use it.",
  permissions: { playbook: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "tool", name: "save_playbook" },
  body: playbookDefinitionBodySchema,
} satisfies HandlerConfig;

const createPlaybookDefinition = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    scopedDb,
    session,
    user,
    body,
    recordAuditEvent,
    getActiveWorkspaceIds,
    getOrgAISettings,
    requestReceipt,
  }) {
    const accessibleWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    const {
      managedAIResidency,
      orgAIConfig,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = await getOrgAISettings();
    return yield* createPlaybookDefinitionHandler({
      admitModelAction: createModelActionAdmitter({
        organizationId: session.activeOrganizationId,
        userId: user.id,
        organizationStateDb: scopedDb,
        actionKind: "playbooks.derive-ask",
      }),
      safeDb,
      organizationId: session.activeOrganizationId,
      accessibleWorkspaceIds,
      orgAIConfig,
      managedAIResidency,
      orgAIConfigStatus,
      promptCachingEnabled,
      editorId: user.id,
      recordAuditEvent,
      body,
      origin: { type: "authored" },
      completeReceipt: async (tx, created) =>
        await completeHandlerReceipt(tx, { requestReceipt, body: created }),
    });
  },
  {
    authorize: authorizeOrganizationReplay,
    authorizeReplay: async ({ body, getActiveWorkspaceIds, safeDb }) =>
      (
        await assertPositionSourcesReadable({
          safeDb,
          accessibleWorkspaceIds: await getActiveWorkspaceIds(),
          positions: body.positions,
          storedPositions: null,
        })
      ).mapError(replayCheckError),
  },
);

export default createPlaybookDefinition;
