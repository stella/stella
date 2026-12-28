/**
 * The work of a `description` processing run: describe one processed file
 * for the member who asked, from its stored text and structure, through the
 * AI action owner (the member's connected computer when it can take the
 * action, the cloud otherwise). It never reads the source file.
 */
import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";

import type { PermissionInput } from "@stll/permissions";

import { member as organizationMembers } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db-types";
import type { documentProcessingRuns } from "@/api/db/schema";
import {
  documentTypes,
  entities,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { RlsDatabase } from "@/api/db/scoped";
import type { RootDatabase, Transaction } from "@/api/db/types";
import { resolveCaching } from "@/api/lib/ai-config";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  type ActionPlaceDeps,
  type CallCloudOptions,
  refusalBeforeStart,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import {
  customerCompletionDeps,
  generateCustomerObject,
} from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import {
  generateArtefact,
  readUnsourcedArtefact,
} from "@/api/lib/ai-generation/provenance";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import { hasCurrentActiveWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import { readBounded } from "@/api/lib/db/read-bounded";
import { loadStructureSourceProjection } from "@/api/lib/document-content-provenance";
import type { CurrentDocumentSource } from "@/api/lib/document-processing-queue-policy";
import {
  describeDocumentPrompt,
  DOCUMENT_DESCRIPTION_LIMITS,
  DOCUMENT_DESCRIPTION_SYSTEM_PROMPT,
  type DocumentDescription,
  documentDescriptionOf,
  documentDescriptionOutputSchema,
  type DocumentTypeList,
} from "@/api/lib/document-understanding/description-layer";
import { readDocumentUnderstandingRecords } from "@/api/lib/document-understanding/read-record";
import { recordDocumentDescription } from "@/api/lib/document-understanding/record-description";
import { isCurrentStructureSource } from "@/api/lib/document-understanding/structure-run";
import { isTextReadingUnfinished } from "@/api/lib/document-understanding/text-reading";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { ActionAdmissionError } from "@/api/lib/rate-limit/action-admission";
import { createModelActionAdmitter } from "@/api/lib/rate-limit/model-action-admission";
import {
  createRootMembershipScopedDb,
  createRootSafeDb,
  createRootScopedDb,
} from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";

type DescriptionRun = Pick<
  typeof documentProcessingRuns.$inferSelect,
  | "entityId"
  | "entityVersionId"
  | "fieldId"
  | "organizationId"
  | "requestedBy"
  | "sourceFileId"
  | "sourceSha256Hex"
  | "workspaceId"
>;

export type DescriptionRunOutcome =
  /** The record already held the current description; nothing ran. */
  | { type: "current" }
  | { type: "described" }
  /** The run's source is no longer the entity's current file. */
  | { type: "source_superseded" }
  /** No member asked, or the member who asked can no longer read the file. */
  | { type: "no_actor" }
  /** Neither a cloud model nor the member's computer describes it now. */
  | { type: "ai_unavailable" }
  /** The member's computer has no place free for a description yet. */
  | { type: "computer_busy" }
  /** The action allowance's period is exhausted until `until`. */
  | { type: "period_exhausted"; until: Date }
  /** The action is switched off; the run waits without using an attempt. */
  | { type: "switched_off" }
  /**
   * The file holds no text yet while its native extraction or OCR still
   * runs: described now, it would stay described as unread.
   */
  | { type: "text_pending" };

/**
 * The organization's stored AI settings could not be read and no computer
 * describes the file instead. Unlike a member whose settings do not allow AI,
 * this fails the attempt, which retries.
 */
class DescriptionSettingsUnreadableError extends TaggedError(
  "DescriptionSettingsUnreadableError",
)<{ message: string; cause: unknown }> {}

/** The model action was refused or its generation failed; the attempt retries. */
class DescriptionGenerationError extends TaggedError(
  "DescriptionGenerationError",
)<{ message: string; cause: unknown }> {}

type DescriptionRunError =
  DescriptionSettingsUnreadableError | DescriptionGenerationError;

const DESCRIPTION_PERMISSIONS = {
  workspace: ["read"],
} as const satisfies PermissionInput;

/** A description answers in a few hundred tokens; this leaves room. */
const DESCRIPTION_MAX_OUTPUT_TOKENS = 4096;
const DESCRIPTION_GENERATION_TIMEOUT_MS = 60_000;

/** One description request, as the AI action owner takes it. */
type DescriptionGeneration = Parameters<
  typeof generateCustomerObject<typeof documentDescriptionOutputSchema>
>[0];

/**
 * Ask the AI action owner for one description: on the member's computer
 * when it can take the action, with the cloud generation it falls back to.
 */
const describeThroughOwner = async (
  options: DescriptionGeneration,
  safeDb: SafeDb,
) =>
  readUnsourcedArtefact(
    (
      await generateArtefact({
        generator: "apps/api/src/lib/document-understanding/description-run.ts",
        // A description reads the file's own text; it cites no decisions.
        sources: { decisionIds: [], inputs: [] },
        generate: async () =>
          await generateCustomerObject(options, {
            ...customerCompletionDeps(safeDb),
            generateObject: async (cloud) =>
              await generateTanStackObjectForTask(cloud),
          }),
      })
    ).unwrap("A description cites no decisions, so its sources always fit"),
  );

export type DescriptionRunDependencies = {
  createAdmitter: typeof createModelActionAdmitter;
  loadAISettings: typeof loadOrgSettingsForAuth;
  /** What the decision where the description runs reads. */
  placeDeps: (safeDb: SafeDb) => ActionPlaceDeps;
  describe: typeof describeThroughOwner;
  recordDescription: typeof recordDocumentDescription;
  /** The row-security database the member's handles run on; the API's own by default. */
  rlsDatabase?: RlsDatabase<Transaction> | undefined;
};

const DEFAULT_DEPENDENCIES: DescriptionRunDependencies = {
  createAdmitter: createModelActionAdmitter,
  loadAISettings: loadOrgSettingsForAuth,
  placeDeps: actionPlaceDeps,
  describe: describeThroughOwner,
  recordDescription: recordDocumentDescription,
};

/**
 * The organization's document types, the only list a match may name. An
 * organization with more types than a prompt lists reads as `too_many`: it is
 * described without a match, and the layer records why, rather than against
 * an arbitrary part of its list.
 */
const readDocumentTypes = async (
  database: Pick<RootDatabase, "select">,
  organizationId: SafeId<"organization">,
): Promise<DocumentTypeList> => {
  const read = await readBounded(
    database
      .select({ key: documentTypes.key, label: documentTypes.label })
      .from(documentTypes)
      .where(eq(documentTypes.organizationId, organizationId))
      .orderBy(asc(documentTypes.sortOrder), asc(documentTypes.key)),
    DOCUMENT_DESCRIPTION_LIMITS.documentTypes,
  );
  switch (read.type) {
    case "complete":
      return { type: "listed", types: read.rows };
    case "overflow":
      return { type: "too_many", cap: read.cap };
    default:
      read satisfies never;
      return panic("Unknown bounded read outcome");
  }
};

/**
 * The member a prefetched description is metered as, as the deadline scout
 * picks one: the member who created the file, else the matter's lead, else
 * the matter's earliest member; null when the matter has no member left.
 */
const resolveMeteringMember = async (
  database: Pick<RootDatabase, "select">,
  run: DescriptionRun,
): Promise<SafeId<"user"> | null> => {
  const candidates = await database
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .innerJoin(
      organizationMembers,
      and(
        eq(organizationMembers.organizationId, run.organizationId),
        eq(organizationMembers.userId, workspaceMembers.userId),
      ),
    )
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(
      entities,
      and(
        eq(entities.id, run.entityId),
        eq(entities.workspaceId, workspaces.id),
      ),
    )
    .where(eq(workspaceMembers.workspaceId, run.workspaceId))
    .orderBy(
      sql`CASE
        WHEN ${workspaceMembers.userId} = ${entities.createdBy} THEN 0
        WHEN ${workspaceMembers.userId} = ${workspaces.leadUserId} THEN 1
        ELSE 2
      END`,
      asc(workspaceMembers.createdAt),
      asc(workspaceMembers.id),
    )
    .limit(1);
  const metered = candidates.at(0);
  return metered ? brandPersistedUserId(metered.userId) : null;
};

type UnavailableRunOptions = {
  placeDeps: ActionPlaceDeps;
  cloud: CallCloudOptions;
  organizationId: SafeId<"organization">;
  /** Null for a run no member asked for, which takes nobody's computer. */
  userId: SafeId<"user"> | null;
};

/**
 * What a run comes to that nothing can describe now; null when a cloud model
 * or the member's computer can. Read before the run is admitted, so that one
 * nothing takes draws no action.
 */
const unavailableRun = async ({
  placeDeps,
  cloud,
  organizationId,
  userId,
}: UnavailableRunOptions): Promise<Result<
  DescriptionRunOutcome,
  DescriptionRunError
> | null> => {
  const refusal = await refusalBeforeStart(
    { ...placeDeps, session: null },
    { ...cloud, actionKind: "documents.describe", organizationId, userId },
  );
  if (refusal === null) {
    return null;
  }
  if (refusal.reason.type === "busy") {
    return Result.ok({ type: "computer_busy" });
  }
  // Read again on the next attempt: nothing is known of the settings, or of
  // the member's computers.
  if (
    cloud.orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable ||
    refusal.reason.type === "policy_unreadable" ||
    refusal.reason.type === "computers_unreadable"
  ) {
    return Result.err(
      new DescriptionSettingsUnreadableError({
        message: refusal.message,
        cause: refusal,
      }),
    );
  }
  return Result.ok({ type: "ai_unavailable" });
};

/** A file with no stored text: described as unread, with no model call. */
const unreadDescription = (textChars: number): DocumentDescription => ({
  summary: "",
  sections: [],
  documentType: null,
  input: {
    textChars,
    readChars: 0,
    textTruncated: false,
    headingsOmitted: 0,
    documentTypes: "not_offered",
  },
  execution: null,
});

/** Another run took the last place on the member's computer. */
const isComputerBusy = (error: unknown): boolean =>
  error instanceof ActionUnavailableError && error.reason.type === "busy";

export const executeDescriptionRun = async ({
  database,
  dependencies = DEFAULT_DEPENDENCIES,
  run,
  source,
}: {
  database: RootDatabase;
  dependencies?: DescriptionRunDependencies;
  run: DescriptionRun;
  source: CurrentDocumentSource | null;
}): Promise<Result<DescriptionRunOutcome, DescriptionRunError>> => {
  if (!isCurrentStructureSource(run, source)) {
    return Result.ok({ type: "source_superseded" });
  }
  const record = (
    await readDocumentUnderstandingRecords({
      entityVersionId: run.entityVersionId,
      tx: database,
      workspaceId: run.workspaceId,
    })
  ).find(
    (candidate) =>
      candidate.fieldId === run.fieldId &&
      candidate.sourceSha256Hex === run.sourceSha256Hex,
  );
  if (record?.description.state === "ready") {
    return Result.ok({ type: "current" });
  }
  // A member who asked is the acting member; a prefetched description has
  // none, so the owner answers it from the cloud, and the matter member who
  // owns the file most closely is the one it is metered as.
  const userId =
    run.requestedBy === null
      ? await resolveMeteringMember(database, run)
      : brandPersistedUserId(run.requestedBy);
  if (userId === null) {
    return Result.ok({ type: "no_actor" });
  }
  const member = { organizationId: run.organizationId, userId };
  const pinned = { ...member, workspaceIds: [run.workspaceId] };
  const inputDb = createRootMembershipScopedDb(
    member,
    dependencies.rlsDatabase,
  );
  const settings = await inputDb(async (tx: Transaction) =>
    (await hasCurrentActiveWorkspaceMemberPermission({
      db: tx,
      organizationId: run.organizationId,
      userId,
      workspaceId: run.workspaceId,
      permissions: DESCRIPTION_PERMISSIONS,
    }))
      ? await dependencies.loadAISettings(tx, member)
      : null,
  );
  if (settings === null) {
    return Result.ok({ type: "no_actor" });
  }
  const { orgAIConfig, orgAIConfigStatus, managedAIResidency } =
    aiWorkSettings(settings);
  const writeSafeDb = createRootSafeDb(pinned, dependencies.rlsDatabase);
  const cloud = {
    dataClass: "customer",
    orgAIConfig,
    orgAIConfigStatus,
    storedChat: null,
    task: "chat",
  } as const;
  const actingUserId = run.requestedBy === null ? null : userId;
  const unavailable = await unavailableRun({
    placeDeps: dependencies.placeDeps(writeSafeDb),
    cloud,
    organizationId: run.organizationId,
    userId: actingUserId,
  });
  if (unavailable !== null) {
    return unavailable;
  }
  const target = {
    entityVersionId: run.entityVersionId,
    fieldId: run.fieldId,
    organizationId: run.organizationId,
    sourceSha256Hex: run.sourceSha256Hex,
  };

  const projection = await loadStructureSourceProjection(
    database,
    "document-description",
    run,
  );
  const text = projection === null ? "" : await projection.readText();
  if (text.trim().length === 0) {
    if (await isTextReadingUnfinished(database, run)) {
      return Result.ok({ type: "text_pending" });
    }
    await dependencies.recordDescription(database, {
      description: unreadDescription(text.length),
      target,
    });
    return Result.ok({ type: "described" });
  }

  const types = await readDocumentTypes(database, run.organizationId);
  const { prompt, input } = describeDocumentPrompt({
    fileName: source.content.fileName,
    structure:
      record === undefined || record.structure.state === "missing"
        ? null
        : record.structure.content,
    text,
    documentTypes: types,
  });
  const writeDb = createRootScopedDb(pinned, dependencies.rlsDatabase);
  const admitted = await dependencies.createAdmitter({
    organizationId: run.organizationId,
    userId,
    organizationStateDb: writeDb,
    actionKind: "documents.describe",
    // The run asks again later and draws its action then.
    notStarted: isComputerBusy,
  })(
    async ({ admission }) =>
      await dependencies.describe(
        {
          ...cloud,
          userId,
          organizationId: run.organizationId,
          // With no acting member, the owner sends the action to the cloud.
          admission: { ...admission, userId: actingUserId },
          tenantWorkspaceIds: [run.workspaceId],
          managedAIResidency,
          analytics: createTanStackAIAnalyticsCallbacks({
            dataClass: "customer",
            feature: "documents.describe",
            modelTask: "chat",
            orgAIConfig,
            modelTier: admission.modelTier,
            properties: {
              organization_id: run.organizationId,
              workspace_id: run.workspaceId,
            },
            traceId: Bun.randomUUIDv7(),
            usageMetering: {
              actionType: "background",
              organizationId: run.organizationId,
              safeDb: writeSafeDb,
              serviceTier: "flex",
              userId,
              workspaceId: run.workspaceId,
            },
          }),
          system: DOCUMENT_DESCRIPTION_SYSTEM_PROMPT,
          prompt,
          maxOutputTokens: DESCRIPTION_MAX_OUTPUT_TOKENS,
          caching: resolveCaching({
            promptCachingEnabled: false,
            task: "chat",
            scopeKey: run.organizationId,
          }),
          serviceTier: "flex",
          deadlineMs: DESCRIPTION_GENERATION_TIMEOUT_MS,
          outputSchema: documentDescriptionOutputSchema,
        },
        writeSafeDb,
      ),
  );
  if (Result.isError(admitted)) {
    const { error } = admitted;
    if (
      ActionAdmissionError.is(error) &&
      error.reason === "period_exhausted" &&
      error.retryAtMs !== undefined
    ) {
      return Result.ok({
        type: "period_exhausted",
        until: new Date(error.retryAtMs),
      });
    }
    if (ActionAdmissionError.is(error) && error.reason === "feature_disabled") {
      return Result.ok({ type: "switched_off" });
    }
    if (isComputerBusy(error)) {
      return Result.ok({ type: "computer_busy" });
    }
    // Any other refusal or a failed generation fails the attempt, which
    // retries like any other failure.
    return Result.err(
      new DescriptionGenerationError({
        message:
          error instanceof Error
            ? error.message
            : "Description generation failed",
        cause: error,
      }),
    );
  }
  await dependencies.recordDescription(database, {
    description: documentDescriptionOf({
      output: admitted.value.object,
      input,
      documentTypes: types,
      execution: admitted.value.execution,
    }),
    target,
  });
  return Result.ok({ type: "described" });
};
