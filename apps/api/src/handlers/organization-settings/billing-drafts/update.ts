import { panic, Result } from "better-result";
import { and, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { API_STORABLE_INSTANT_CHECK } from "@stll/api-contract/api-date";
import { BILLING_GUIDELINE_RESTRICTED_SKILL_CODE } from "@stll/api-contract/skill-access";

import type { Transaction } from "@/api/db/root";
import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import {
  agentSkillGrants,
  agentSkillResources,
  agentSkills,
  AI_BILLING_DRAFTS_MODE,
  billingGuidelineFiles,
  contacts,
  DEFAULT_AI_BILLING_DRAFTS_MODE,
  organizationSettings,
} from "@/api/db/schema";
import { EDITABLE_AGENT_SKILL_ORIGINS } from "@/api/lib/agent-skills/origin";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  BILLING_GUIDELINE_MAX_FILES_PER_CLIENT,
  BILLING_GUIDELINE_MAX_FIRM_FILES,
  billingGuidelineScopeCap,
} from "@/api/lib/billing/billing-guidelines";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, uniqueItems } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { projectionPayload } from "@/api/lib/projection-totality";
import { announceContactSetChanged } from "@/api/lib/resource-realtime";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const permissions = {
  organizationSettings: ["update"],
} satisfies HandlerConfig["permissions"];
const CONFIGURATION_FAILURES = {
  invalid_client: { status: 404, message: "Client not found" },
  invalid_files: {
    status: 400,
    message:
      "Billing guidelines must be files of published team skills in this organization",
  },
  // The other direction, taking a guideline's skill away from everyone, is
  // refused by removeSkillAccess.
  restricted_files: {
    status: 409,
    code: BILLING_GUIDELINE_RESTRICTED_SKILL_CODE,
    message:
      "Everyone drafts time entries by a billing guideline, but not everyone has access to this skill. Give the whole organization access to it, or choose a file of another skill.",
  },
  stale: {
    status: 409,
    message: "Billing draft settings changed; reload and try again",
  },
} as const;

type ResourceValidationOptions = {
  /** Already chosen in this scope: these stay, published or not. */
  boundIds: SafeId<"agentSkillResource">[];
  tx: Transaction;
  organizationId: SafeId<"organization">;
  resourceIds: SafeId<"agentSkillResource">[];
};

const validateBillingResources = async ({
  boundIds,
  tx,
  organizationId,
  resourceIds,
}: ResourceValidationOptions) => {
  if (resourceIds.length === 0) {
    return "valid" as const;
  }
  const resources = await readBounded(
    tx
      .select({
        id: agentSkillResources.id,
        everyone: sql<boolean>`EXISTS (
          SELECT 1 FROM ${agentSkillGrants}
          WHERE ${and(
            eq(agentSkillGrants.organizationId, organizationId),
            eq(agentSkillGrants.granteeType, "organization"),
            or(
              eq(agentSkillGrants.skillId, agentSkills.id),
              isNull(agentSkillGrants.skillId),
            ),
          )}
        )`,
      })
      .from(agentSkillResources)
      .innerJoin(agentSkills, eq(agentSkills.id, agentSkillResources.skillId))
      .where(
        and(
          eq(agentSkillResources.organizationId, organizationId),
          eq(agentSkills.organizationId, organizationId),
          eq(agentSkills.scope, "team"),
          or(
            eq(agentSkills.publication, "published"),
            inArray(agentSkillResources.id, boundIds),
          ),
          inArray(agentSkills.origin, EDITABLE_AGENT_SKILL_ORIGINS),
          like(agentSkillResources.path, "references/%"),
          inArray(agentSkillResources.id, resourceIds),
        ),
      ),
    BILLING_GUIDELINE_MAX_FILES_PER_CLIENT,
  );
  if (
    resources.type !== "complete" ||
    resources.rows.length !== resourceIds.length
  ) {
    return "invalid_files" as const;
  }
  return resources.rows.every(
    ({ id, everyone }) => everyone || boundIds.includes(id),
  )
    ? ("valid" as const)
    : ("restricted_files" as const);
};

type BillingFileBindingOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  clientId?: SafeId<"contact">;
};

const loadBillingFileBindings = async ({
  tx,
  organizationId,
  clientId,
}: BillingFileBindingOptions) => {
  const bindings = await readBounded(
    tx
      .select({ resourceId: billingGuidelineFiles.resourceId })
      .from(billingGuidelineFiles)
      .where(
        and(
          eq(billingGuidelineFiles.organizationId, organizationId),
          clientId
            ? eq(billingGuidelineFiles.clientId, clientId)
            : isNull(billingGuidelineFiles.clientId),
        ),
      ),
    billingGuidelineScopeCap(clientId),
  );
  return bindings.type === "complete"
    ? bindings.rows
    : panic("Billing guideline bindings exceed their configured cap", {
        organizationId,
        clientId,
      });
};

const billingDraftConfigurationBodySchema = v.strictObject({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  mode: v.optional(v.enum(AI_BILLING_DRAFTS_MODE)),
  clientId: v.optional(resourceIdSchema("contact")),
  resourceIds: v.optional(
    v.pipe(
      v.array(resourceIdSchema("agentSkillResource")),
      v.maxLength(BILLING_GUIDELINE_MAX_FILES_PER_CLIENT),
      uniqueItems(),
    ),
  ),
  timeBillingFormat: v.optional(
    v.union([v.literal("categories"), v.literal("ledes")]),
  ),
});

type BillingDraftAuditChangesOptions = {
  body: v.InferOutput<typeof billingDraftConfigurationBodySchema>;
  previousMode: v.InferOutput<
    typeof billingDraftConfigurationBodySchema
  >["mode"];
  previousResourceIds: SafeId<"agentSkillResource">[];
  previousClientFormat: string | null;
};

const billingDraftAuditChanges = ({
  body,
  previousMode,
  previousResourceIds,
  previousClientFormat,
}: BillingDraftAuditChangesOptions) => ({
  ...(body.mode !== undefined
    ? {
        aiBillingDraftsMode: {
          old: previousMode ?? DEFAULT_AI_BILLING_DRAFTS_MODE,
          new: body.mode,
        },
      }
    : {}),
  ...(body.resourceIds !== undefined
    ? {
        billingGuidelineResourceIds: {
          old: previousResourceIds,
          new: body.resourceIds,
        },
      }
    : {}),
  ...(body.timeBillingFormat !== undefined
    ? {
        timeBillingFormat: {
          old: previousClientFormat,
          new: body.timeBillingFormat,
        },
      }
    : {}),
});

const responseSchema = v.strictObject({
  updated: v.literal(true),
  updatedAt: v.pipe(
    v.string(),
    v.maxLength(30),
    v.isoTimestamp(),
    API_STORABLE_INSTANT_CHECK,
  ),
});

const config = {
  effect: "write",
  // Each field sent replaces only its own value (the mode, one client's
  // guideline set, that client's format); absent fields stay unchanged.
  contract: "patch",
  description:
    "Update only the supplied AI billing draft settings. Send expectedUpdatedAt " +
    "unchanged from organization-settings.billing-drafts.get; a stale value " +
    "is refused. Mode applies to the organization. ResourceIds replace the " +
    "firm guideline when clientId is omitted, or that client's guideline set " +
    "when supplied. TimeBillingFormat requires clientId. Omitted fields stay unchanged.",
  permissions,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: organizationResourceSetUpdates([
    RESOURCE_TYPE.ORGANIZATION,
    RESOURCE_TYPE.CONTACT,
  ]),
  response: { 200: responseSchema },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: {
    type: "capability",
    reason: "billing_admin",
    consumesServices: false,
  },
  body: billingDraftConfigurationBodySchema,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["billingDraftSettings"],
  },
} satisfies HandlerConfig;

const updateBillingDraftConfiguration = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    if (
      !body.clientId &&
      ((body.resourceIds?.length ?? 0) > BILLING_GUIDELINE_MAX_FIRM_FILES ||
        body.timeBillingFormat !== undefined)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message:
            "A firm has one billing guideline file; billing format requires a client",
        }),
      );
    }
    const result = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        await withAggregateLock({
          aggregate: "billingDraftSettings",
          id: { organizationId },
          tx,
        });
        const oldFiles = await loadBillingFileBindings({
          tx,
          organizationId,
          ...(body.clientId === undefined ? {} : { clientId: body.clientId }),
        });
        if (body.resourceIds !== undefined) {
          const files = await validateBillingResources({
            tx,
            boundIds: oldFiles.map(({ resourceId }) => resourceId),
            organizationId,
            resourceIds: body.resourceIds,
          });
          if (files !== "valid") {
            return { type: files };
          }
        }
        const settingsRow = (
          await tx
            .select({
              id: organizationSettings.id,
              mode: organizationSettings.aiBillingDraftsMode,
              updatedAt: organizationSettings.updatedAt,
              updatedAtToken: timestampCasToken(organizationSettings.updatedAt),
            })
            .from(organizationSettings)
            .where(eq(organizationSettings.organizationId, organizationId))
            .limit(1)
        ).at(0);
        let previousClientFormat:
          (typeof contacts.$inferSelect)["timeBillingFormat"] | null = null;
        if (body.clientId) {
          const client = (
            await tx
              .select({ id: contacts.id, format: contacts.timeBillingFormat })
              .from(contacts)
              .where(
                and(
                  eq(contacts.organizationId, organizationId),
                  eq(contacts.id, body.clientId),
                ),
              )
              .limit(1)
          ).at(0);
          if (client === undefined) {
            return { type: "invalid_client" } as const;
          }
          previousClientFormat = client.format;
        }
        // Enabling needs no guideline file: until a firm file is bound,
        // consenting members draft plain descriptions.
        if (
          enforceWritePrecondition({
            type: "updatedAt",
            field: "expectedUpdatedAt",
            storedUpdatedAt: settingsRow?.updatedAt ?? new Date(0),
            expectedUpdatedAt: body.expectedUpdatedAt,
            resource: "Billing draft settings",
          })
        ) {
          return { type: "stale" } as const;
        }
        const updatedAt = new Date();
        const claimedSettings = settingsRow
          ? (
              await tx
                .update(organizationSettings)
                .set({
                  ...(body.mode === undefined
                    ? {}
                    : { aiBillingDraftsMode: body.mode }),
                  updatedAt,
                })
                .where(
                  and(
                    eq(organizationSettings.id, settingsRow.id),
                    eq(organizationSettings.organizationId, organizationId),
                    timestampMatchesCasToken(
                      organizationSettings.updatedAt,
                      settingsRow.updatedAtToken,
                    ),
                  ),
                )
                .returning({ updatedAt: organizationSettings.updatedAt })
            ).at(0)
          : (
              await tx
                .insert(organizationSettings)
                .values({
                  id: createSafeId<"organizationSettings">(),
                  organizationId,
                  ...(body.mode === undefined
                    ? {}
                    : { aiBillingDraftsMode: body.mode }),
                  updatedAt,
                })
                .onConflictDoNothing()
                .returning({ updatedAt: organizationSettings.updatedAt })
            ).at(0);
        if (!claimedSettings) {
          return abortTransaction(
            new HandlerError(CONFIGURATION_FAILURES.stale),
          );
        }
        if (body.timeBillingFormat !== undefined && body.clientId) {
          const updatedClients = await tx
            .update(contacts)
            .set({ timeBillingFormat: body.timeBillingFormat })
            .where(
              and(
                eq(contacts.id, body.clientId),
                eq(contacts.organizationId, organizationId),
                previousClientFormat === null
                  ? isNull(contacts.timeBillingFormat)
                  : eq(contacts.timeBillingFormat, previousClientFormat),
              ),
            )
            .returning({ id: contacts.id });
          if (updatedClients.length === 0) {
            return abortTransaction(
              new HandlerError(CONFIGURATION_FAILURES.stale),
            );
          }
        }
        if (body.resourceIds !== undefined) {
          await tx
            .delete(billingGuidelineFiles)
            .where(
              and(
                eq(billingGuidelineFiles.organizationId, organizationId),
                body.clientId
                  ? eq(billingGuidelineFiles.clientId, body.clientId)
                  : isNull(billingGuidelineFiles.clientId),
              ),
            );
          if (body.resourceIds.length > 0) {
            await tx.insert(billingGuidelineFiles).values(
              body.resourceIds.map((resourceId) => ({
                organizationId,
                resourceId,
                clientId: body.clientId ?? null,
              })),
            );
          }
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          changes: billingDraftAuditChanges({
            body,
            previousMode: settingsRow?.mode,
            previousResourceIds: oldFiles.map(({ resourceId }) => resourceId),
            previousClientFormat,
          }),
        });
        return {
          type: "updated",
          updatedAt: claimedSettings.updatedAt,
        } as const;
      }),
    );
    if (result.type === "updated") {
      if (body.timeBillingFormat !== undefined && body.clientId) {
        announceContactSetChanged(organizationId);
      }
      return Result.ok(
        projectionPayload(responseSchema, {
          updated: true,
          updatedAt: result.updatedAt.toISOString(),
        }),
      );
    }
    return Result.err(new HandlerError(CONFIGURATION_FAILURES[result.type]));
  },
);

export default updateBillingDraftConfiguration;
