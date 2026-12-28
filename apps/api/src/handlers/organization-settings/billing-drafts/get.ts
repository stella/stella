import { Result } from "better-result";
import * as v from "valibot";

import { API_STORABLE_INSTANT_CHECK } from "@stll/api-contract/api-date";

import {
  AI_BILLING_DRAFTS_MODES,
  DEFAULT_AI_BILLING_DRAFTS_MODE,
} from "@/api/db/schema";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  billingGuidelineFileCap,
  loadBillingGuidelines,
  loadUnpublishedGuidelineFiles,
} from "@/api/lib/billing/billing-guidelines";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { projectionPayload } from "@/api/lib/projection-totality";

const permissions = {
  organizationSettings: ["update"],
} satisfies HandlerConfig["permissions"];
const clientQuerySchema = v.object({
  clientId: v.optional(resourceIdSchema("contact")),
});

const responseSchema = v.strictObject({
  mode: v.picklist(AI_BILLING_DRAFTS_MODES),
  updatedAt: v.pipe(
    v.string(),
    v.maxLength(30),
    v.isoTimestamp(),
    API_STORABLE_INSTANT_CHECK,
  ),
  files: v.pipe(
    v.array(
      v.strictObject({
        fileId: resourceIdSchema("agentSkillResource"),
        fileName: v.pipe(
          v.string(),
          v.maxLength(LIMITS.agentSkillResourcePathMaxChars),
        ),
        content: v.pipe(
          v.string(),
          v.maxLength(LIMITS.agentSkillResourceMaxChars),
        ),
        clientId: v.nullable(resourceIdSchema("contact")),
      }),
    ),
    v.maxLength(billingGuidelineFileCap(1)),
  ),
  unpublishedFiles: v.pipe(
    v.array(
      v.strictObject({
        fileId: resourceIdSchema("agentSkillResource"),
        fileName: v.pipe(
          v.string(),
          v.maxLength(LIMITS.agentSkillResourcePathMaxChars),
        ),
        skillId: resourceIdSchema("agentSkill"),
        skillName: v.pipe(v.string(), v.maxLength(64)),
        clientId: v.nullable(resourceIdSchema("contact")),
      }),
    ),
    v.maxLength(billingGuidelineFileCap(1)),
  ),
  timeBillingFormat: v.picklist(["categories", "ledes"]),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the organization's AI billing draft mode and guideline files, plus " +
    "a client's billing format when clientId is supplied. No draft uses " +
    "unpublishedFiles until skills.publish publishes their skill. Pass updatedAt " +
    "unchanged as expectedUpdatedAt to organization-settings.billing-drafts.update.",
  permissions,
  featureAccess: { featureId: "time-billing", type: "required" },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  access: "read",
  mcp: {
    type: "capability",
    reason: "billing_admin",
    readClass: "tenant",
    consumesServices: false,
  },
  query: clientQuerySchema,
  response: { 200: responseSchema },
} satisfies HandlerConfig;

const readBillingDraftConfiguration = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const organizationId = session.activeOrganizationId;
    const clientId = query.clientId;
    const clientIds = clientId ? [clientId] : [];
    const [orgResult, filesResult, unpublishedResult] = await Promise.all([
      safeDb(async (tx) => {
        const settings = await tx.query.organizationSettings.findFirst({
          where: { organizationId: { eq: organizationId } },
          columns: { aiBillingDraftsMode: true, updatedAt: true },
        });
        const client = clientId
          ? await tx.query.contacts.findFirst({
              where: {
                id: { eq: clientId },
                organizationId: { eq: organizationId },
              },
              columns: { timeBillingFormat: true },
            })
          : undefined;
        return { settings, client };
      }),
      loadBillingGuidelines({
        safeDb,
        organizationId,
        clientIds,
      }),
      loadUnpublishedGuidelineFiles({ safeDb, organizationId, clientIds }),
    ]);
    const { settings, client } = yield* orgResult;
    const files = yield* filesResult;
    const unpublishedFiles = yield* unpublishedResult;
    if (query.clientId !== undefined && client === undefined) {
      return Result.err(
        new HandlerError({ status: 404, message: "Client not found" }),
      );
    }
    return Result.ok(
      projectionPayload(responseSchema, {
        mode: settings?.aiBillingDraftsMode ?? DEFAULT_AI_BILLING_DRAFTS_MODE,
        updatedAt: (settings?.updatedAt ?? new Date(0)).toISOString(),
        files,
        unpublishedFiles,
        timeBillingFormat: client?.timeBillingFormat ?? "categories",
      }),
    );
  },
);

export default readBillingDraftConfiguration;
