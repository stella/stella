/**
 * A matter on PostgreSQL whose documents are classified by type, with one
 * playbook for each type. Playbooks start through the handlers people start
 * them with, and every queued document runs on the production executor.
 * Replaced are the model, the parsed files, the organization's AI settings,
 * and the run state and queue Redis holds.
 */
import { panic, Result } from "better-result";
import { spyOn } from "bun:test";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { PlaybookRunProjection } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { ConditionNode } from "@stll/conditions";
import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  cellMetadata,
  documentReviewFindings,
  documentReviewRuns,
  documentTypes,
  entities,
  entityVersions,
  fields,
  playbookDefinitions,
  playbookDefinitionVersions,
  properties,
  propertyDependencies,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createDocumentType from "@/api/handlers/document-types/create";
import { lockDocumentTypeNames } from "@/api/handlers/document-types/names";
import renameDocumentType from "@/api/handlers/document-types/update";
import { createAutoRunPlaybooks } from "@/api/handlers/playbooks/applicable/run";
import { createRunPlaybook } from "@/api/handlers/playbooks/run";
import retryCell from "@/api/handlers/workspaces/cells/retry";
import { createWorkflowStart } from "@/api/handlers/workspaces/workflow/start";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import {
  loadLatestApprovedVersion,
  loadLatestApprovedVersions,
} from "@/api/lib/document-review/approved-playbook-versions";
import { openPlaybookRun } from "@/api/lib/document-review/open-playbook-run";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import type { ExtractionRunDb } from "@/api/lib/extraction-runs/store";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { deletePlaybookColumns } from "@/api/lib/properties/delete-playbook-columns";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedExtractionRunId } from "@/api/lib/safe-id-boundaries";
import * as modelTransport from "@/api/lib/tanstack-ai-generate";
import * as workflowQueue from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import { generateBatch } from "@/api/lib/workflow/generate-batch";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import { columnRunRefusal } from "@/api/lib/workflow/materialize-playbook-run";
import type { PlaybookPositions } from "@/api/lib/workflow/playbook-positions";
import { PLAYBOOK_VERSION_SOURCE } from "@/api/lib/workflow/playbook-positions";
import * as rootRunStateStore from "@/api/lib/workflow/root-run-state-store";
import { resolveApplicablePlaybooks } from "@/api/lib/workflow/route-playbooks";
import * as waitingStarts from "@/api/lib/workflow/run-waiting-starts";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import { extractionOrgSettings } from "@/api/tests/helpers/extraction-start-authority";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { heldRunStates } from "@/api/tests/helpers/held-run-states";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { isBlockingAny } from "@/api/tests/helpers/wait-for-blocked-pid";
import type { QueuedWorkflowJob } from "@/api/tests/helpers/workflow-queue-jobs";
import { API_TEST_WAIT_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const TYPES = { lease: "Lease", nda: "NDA" } as const;
type TypeKey = keyof typeof TYPES;
const TYPE_KEYS = ["lease", "nda"] as const satisfies readonly TypeKey[];

const EXTRACTED_ANSWER = "Thirty days' written notice.";

// Read before a test replaces the export.
const { processWorkflowEntityRun, startWorkflow } = workflowQueue;

type StartArgs = Parameters<typeof startWorkflow>[0];
type Fixture = Parameters<Parameters<typeof withContactParties>[1]>[0];
export type ClassifiedMatter = Awaited<ReturnType<typeof openMatter>>;

const reviewPositions = (): PlaybookPositions => ({
  version: 3,
  items: [
    {
      mode: "graded",
      sourceId: createSafeId<"property">(),
      issue: "Notice period",
      severity: "high",
      enabled: true,
      standard: {
        source: "tiers",
        tiers: {
          acceptable: {
            rules: [],
            ideal: { source: "inline", text: EXTRACTED_ANSWER },
          },
          fallback: { entries: [] },
          notAcceptable: { rules: [] },
        },
      },
      ask: {
        mode: "manual",
        question: "What is the notice period?",
        content: { version: 1, type: "text" },
      },
    },
  ],
});

type Sorting = {
  /** The type name the model gives the next document it sorts. */
  typeName: string;
  /** What others do once the next batch has claimed its cells. */
  meanwhile: (() => Promise<void>) | null;
};

const replaceModel = (
  runState: ReturnType<typeof heldRunStates>["store"],
  sorting: Sorting,
): { mockRestore: () => void }[] => [
  spyOn(rootRunStateStore, "getRootWorkflowRunStateStore").mockReturnValue(
    runState,
  ),
  spyOn(aiConfigLoader, "loadOrgAISettings").mockImplementation(
    async () =>
      await Promise.resolve(
        Result.ok({
          orgAIConfig: extractionOrgSettings.orgAIConfig,
          promptCachingEnabled: false,
          managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
        }),
      ),
  ),
  spyOn(waitingStarts, "runWaitingStarts").mockImplementation(
    async () => await Promise.resolve(),
  ),
  spyOn(batchGenerator, "getBatchGenerator").mockReturnValue(
    async (options) => {
      const { meanwhile } = sorting;
      sorting.meanwhile = null;
      await meanwhile?.();
      return await generateBatch(options, {
        fetchAndPrepareFiles: async () => await Promise.resolve([]),
        generateWorkflowData: async ({ files, properties: asked }) =>
          await Promise.resolve(
            Result.ok({
              output: Object.fromEntries(
                asked.map(({ id, content }) => [
                  id,
                  {
                    answer:
                      content.type === "single-select"
                        ? sorting.typeName
                        : EXTRACTED_ANSWER,
                    justification: [],
                  },
                ]),
              ),
              refusedPropertyIds: new Set<SafeId<"property">>(),
              properties: asked,
              fit: { type: "whole" as const, files },
            }),
          ),
      });
    },
  ),
  spyOn(modelTransport, "generateTanStackObjectForTask").mockImplementation(
    asTestRaw<typeof modelTransport.generateTanStackObjectForTask>(
      async () =>
        await Promise.resolve({
          tier: "compliant",
          rationale: "The clause gives what the standard asks for.",
        }),
    ),
  ),
];

const openMatter = async (
  {
    database,
    scope,
    scopedDb,
    organizationId,
    userId,
    matter: { id: workspaceId },
  }: Fixture,
  runState: ReturnType<typeof heldRunStates>["store"],
  sorting: Sorting,
  databaseUrl: string,
) => {
  const fileId = createSafeId<"property">();
  const classifierId = createSafeId<"property">();
  const typeIds = {
    lease: createSafeId<"documentType">(),
    nda: createSafeId<"documentType">(),
  };
  const playbookIds = {
    lease: createSafeId<"playbookDefinition">(),
    nda: createSafeId<"playbookDefinition">(),
  };
  const optionsNamed = (names: readonly string[]) => ({
    version: 1 as const,
    type: "single-select" as const,
    options: names.map((value) => ({ value, color: "blue" as const })),
    fallback: null,
  });

  await scopedDb(async (tx) => {
    await tx.insert(properties).values([
      {
        id: fileId,
        workspaceId,
        name: "File",
        system: true,
        status: "fresh",
        content: { type: "file", version: 1 },
        tool: { type: "manual-input", version: 1 },
      },
      {
        id: classifierId,
        workspaceId,
        name: "Document Type",
        role: "document-type-classifier",
        status: "fresh",
        content: optionsNamed(Object.values(TYPES)),
        tool: { version: 1, type: "ai-model", prompt: "Classify it." },
      },
    ]);
    await tx.insert(propertyDependencies).values({
      workspaceId,
      propertyId: classifierId,
      dependsOnPropertyId: fileId,
      condition: null,
    });
    await tx.insert(documentTypes).values(
      TYPE_KEYS.map((key) => ({
        id: typeIds[key],
        organizationId,
        key,
        label: TYPES[key],
      })),
    );
    await tx.insert(playbookDefinitions).values(
      TYPE_KEYS.map((key) => ({
        id: playbookIds[key],
        organizationId,
        name: `${TYPES[key]} review`,
        positions: reviewPositions(),
        scope: { documentTypeKey: key },
      })),
    );
  });

  const extractionRuns = createExtractionRunStore(
    asTestRaw<ExtractionRunDb>(database),
  );
  /** Starts a run and, before answering, runs every document it queued. */
  const startAndRun = async (args: StartArgs) => {
    const jobs: QueuedWorkflowJob[] = [];
    const started = await startWorkflow({
      ...args,
      runStateStore: runState,
      extractionRunStore: extractionRuns,
      kickoff: async ({ run }) =>
        await run(new AbortController().signal, async () => undefined),
      queue: asTestRaw<NonNullable<StartArgs["queue"]>>({
        addBulk: async (queued: QueuedWorkflowJob[]) => {
          await Promise.resolve();
          jobs.push(...queued);
          return [];
        },
        remove: async () => await Promise.resolve(1),
      }),
    });
    for (const { data } of jobs) {
      // db-await-in-loop: the documents of one test matter, one after another
      await processWorkflowEntityRun({
        actor: createRootRunActor(
          { organizationId, workspaceId, userId, runId: data.requestId },
          brandPersistedExtractionRunId,
          database,
        ),
        admission: testModelAdmission(organizationId),
        data,
        signal: new AbortController().signal,
        extractionRuns,
      });
    }
    return started;
  };

  const runPlaybook = createRunPlaybook({
    authorizeExtractionStart,
    loadLatestApprovedVersion,
    openPlaybookRun,
    startWorkflow: startAndRun,
  });
  const runApplicable = createAutoRunPlaybooks({
    authorizeExtractionStart,
    loadLatestApprovedVersions,
    openPlaybookRun,
    resolveApplicablePlaybooks,
    startWorkflow: startAndRun,
  });
  const runColumns = createWorkflowStart({
    authorizeExtractionStart,
    columnRunRefusal,
    startWorkflow: startAndRun,
  });
  const runWaitedColumns = createWorkflowStart({
    authorizeExtractionStart,
    columnRunRefusal: async () => await Promise.resolve(null),
    startWorkflow: startAndRun,
  });
  const context = (route: string) => {
    const request = new Request(`https://example.test/${route}`, {
      method: "POST",
    });
    return {
      workspaceId,
      request,
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      memberRole: sessionMemberRole("owner"),
      orgAIConfig: extractionOrgSettings.orgAIConfig,
      safeDb: createSafeDb(database, scope, organizationId, userId),
      scopedDb,
      audit: createAuditRecorder({
        organizationId,
        workspaceId,
        userId,
        request,
        server: null,
      }),
    };
  };

  const readAnswers = async () =>
    await database
      .select({
        name: entities.name,
        versionId: entityVersions.id,
        propertyId: fields.propertyId,
        content: fields.content,
      })
      .from(entities)
      .innerJoin(
        entityVersions,
        eq(entityVersions.id, entities.currentVersionId),
      )
      .innerJoin(fields, eq(fields.entityVersionId, entityVersions.id))
      .where(eq(entities.workspaceId, workspaceId));

  const startDocuments = async (entityIds: SafeId<"entity">[]) =>
    await runColumns.handler(
      createTestHandlerContext<Parameters<typeof runColumns.handler>[0]>({
        ...context("workflow/start"),
        params: { workspaceId },
        body: { entityIds },
      }),
    );

  /** A document as uploaded, or already sorted when a type name is given. */
  const insertDocument = async (name: string, typeName: string | null) => {
    const entityId = createSafeId<"entity">();
    const versionId = createSafeId<"entityVersion">();
    await scopedDb(async (tx) => {
      await tx
        .insert(entities)
        .values({ id: entityId, workspaceId, kind: "document", name });
      await tx
        .insert(entityVersions)
        .values({ id: versionId, workspaceId, entityId });
      await tx
        .update(entities)
        .set({ currentVersionId: versionId })
        .where(eq(entities.id, entityId));
      await tx.insert(fields).values([
        {
          id: createSafeId<"field">(),
          workspaceId,
          propertyId: fileId,
          entityVersionId: versionId,
          content: {
            version: 1,
            type: "file",
            id: Bun.randomUUIDv7(),
            fileName: `${name}.docx`,
            mimeType: DOCX_MIME_TYPE,
            sizeBytes: 1024,
            encrypted: false,
            sha256Hex: "c".repeat(64),
            pdfFileId: null,
          },
        },
      ]);
      if (typeName !== null) {
        await tx.insert(fields).values({
          id: createSafeId<"field">(),
          workspaceId,
          propertyId: classifierId,
          entityVersionId: versionId,
          content: { version: 1, type: "single-select", value: typeName },
        });
      }
    });
    return entityId;
  };

  return {
    addDocument: async (name: string, typeName: string) => {
      await insertDocument(name, typeName);
    },
    /** A new document and the start every upload asks for: it names the
     *  document and no column. The model sorts it as `typeName`. */
    upload: async (name: string, typeName: string) => {
      const entityId = await insertDocument(name, null);
      sorting.typeName = typeName;
      return await startDocuments([entityId]);
    },
    /** The start that follows an edit of one of the document's cells. The model
     *  sorts the document as `typeName`. */
    runDocument: async (name: string, typeName: string) => {
      const [document] = await database
        .select({ id: entities.id })
        .from(entities)
        .where(
          and(eq(entities.workspaceId, workspaceId), eq(entities.name, name)),
        );
      if (document === undefined) {
        return panic("There is no such document", { name });
      }
      sorting.typeName = typeName;
      return await startDocuments([document.id]);
    },
    /** Lets `act` happen in the next run, after its first batch has claimed
     *  its cells and before the model answers. */
    onceClaimed: (act: () => Promise<void>) => {
      sorting.meanwhile = act;
    },
    /** The type name each document has. */
    sorted: async () =>
      Object.fromEntries(
        (await readAnswers()).flatMap(({ name, propertyId, content }) =>
          propertyId === classifierId && content.type === "single-select"
            ? [[name, content.value]]
            : [],
        ),
      ),
    /** Approves the playbook as it is; a run then uses this version, and the
     *  type it was for, whatever is edited later. */
    approvePlaybook: async (key: TypeKey) => {
      const [playbook] = await database
        .select({
          name: playbookDefinitions.name,
          positions: playbookDefinitions.positions,
          scope: playbookDefinitions.scope,
        })
        .from(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookIds[key]));
      await database.insert(playbookDefinitionVersions).values({
        ...(playbook ?? panic("There is no such playbook")),
        id: createSafeId<"playbookDefinitionVersion">(),
        organizationId,
        playbookDefinitionId: playbookIds[key],
        version: 1,
        source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
        createdBy: userId,
      });
    },
    /** A type can only be deleted once no playbook is for it. */
    deleteType: async (key: TypeKey) => {
      await database
        .update(playbookDefinitions)
        .set({ scope: null })
        .where(eq(playbookDefinitions.id, playbookIds[key]));
      await database
        .delete(documentTypes)
        .where(eq(documentTypes.id, typeIds[key]));
    },
    /** Gives a document another of the names the matter offers. */
    sortAgain: async (name: string, typeName: string) => {
      const answer = (await readAnswers()).find(
        (candidate) =>
          candidate.name === name && candidate.propertyId === classifierId,
      );
      if (answer === undefined) {
        panic("There is no such document", { name });
      }
      await database
        .update(fields)
        .set({
          content: { version: 1, type: "single-select", value: typeName },
        })
        .where(
          and(
            eq(fields.entityVersionId, answer.versionId),
            eq(fields.propertyId, classifierId),
          ),
        );
    },
    /** A person fixes one document's answers, so no run may change them. */
    lockAnswers: async (name: string) => {
      const columns = (await readAnswers()).filter(
        (answer) =>
          answer.name === name &&
          answer.propertyId !== fileId &&
          answer.propertyId !== classifierId,
      );
      if (columns.length === 0) {
        panic("There is no answer to lock", { name });
      }
      await database.insert(cellMetadata).values(
        columns.map(({ propertyId, versionId }) => ({
          workspaceId,
          propertyId,
          entityVersionId: versionId,
          metadata: { version: 1 as const, manualFlags: [], locked: true },
        })),
      );
    },
    /** The names of the documents with an extracted answer. */
    answered: async () =>
      (await readAnswers())
        .filter(
          ({ content }) =>
            content.type === "text" && content.value === EXTRACTED_ANSWER,
        )
        .map(({ name }) => name)
        .toSorted(),
    /** What the playbook's verdict cell of one document holds. */
    verdictsOf: async (name: string) => {
      const columns = await database
        .select({ id: properties.id, tool: properties.tool })
        .from(properties)
        .where(eq(properties.workspaceId, workspaceId));
      const verdictIds = new Set(
        columns
          .filter(({ tool }) => tool.type === "playbook-verdict")
          .map(({ id }) => id),
      );
      return (await readAnswers())
        .filter(
          (answer) => answer.name === name && verdictIds.has(answer.propertyId),
        )
        .map(({ content }) => content);
    },
    /** Every row a playbook run may write in the matter, as stored. */
    stored: async () => ({
      answers: await database
        .select()
        .from(fields)
        .where(eq(fields.workspaceId, workspaceId))
        .orderBy(fields.id),
      cells: await database
        .select()
        .from(cellMetadata)
        .where(eq(cellMetadata.workspaceId, workspaceId))
        .orderBy(cellMetadata.entityVersionId, cellMetadata.propertyId),
      columns: await database
        .select()
        .from(properties)
        .where(eq(properties.workspaceId, workspaceId))
        .orderBy(properties.id),
      gates: await database
        .select()
        .from(propertyDependencies)
        .where(eq(propertyDependencies.workspaceId, workspaceId))
        .orderBy(propertyDependencies.id),
      reviews: await database
        .select()
        .from(documentReviewRuns)
        .where(eq(documentReviewRuns.workspaceId, workspaceId))
        .orderBy(documentReviewRuns.id),
      findings: await database
        .select()
        .from(documentReviewFindings)
        .where(eq(documentReviewFindings.workspaceId, workspaceId))
        .orderBy(documentReviewFindings.id),
    }),
    /** The names the matter's Document Type column offers. */
    offer: async (names: readonly string[]) => {
      await database
        .update(properties)
        .set({ content: optionsNamed(names) })
        .where(eq(properties.id, classifierId));
      // As saving the column does, for everything that depends on it.
      await database
        .update(properties)
        .set({ status: "stale" })
        .where(
          and(
            eq(properties.workspaceId, workspaceId),
            isNotNull(properties.playbookSourceId),
          ),
        );
    },
    /** Replaces what the playbook's columns wait for with something this
     *  release cannot read. */
    garbleGates: async (key: TypeKey) => {
      await database
        .update(propertyDependencies)
        .set({ condition: sql`'{"type":"from-another-release"}'::jsonb` })
        .where(
          and(
            eq(propertyDependencies.dependsOnPropertyId, classifierId),
            inArray(
              propertyDependencies.propertyId,
              database
                .select({ id: properties.id })
                .from(properties)
                .where(eq(properties.playbookDefinitionId, playbookIds[key])),
            ),
          ),
        );
    },
    /** Makes the Document Type column one that people fill in, as saving it
     *  with that setting does. */
    fillInByHand: async () => {
      await database
        .update(properties)
        .set({ role: null, tool: { version: 1, type: "manual-input" } })
        .where(eq(properties.id, classifierId));
    },
    /** Lets one of the playbook's two columns wait for another type name, as a
     *  person can in the column's settings. */
    waitFor: async (
      key: TypeKey,
      column: "ai-model" | "playbook-verdict",
      typeName: string,
    ) => {
      const condition: ConditionNode = {
        type: "compare",
        left: { type: "property", propertyId: classifierId },
        op: "eq",
        right: { type: "literal", value: typeName },
      };
      await database
        .update(propertyDependencies)
        .set({ condition })
        .where(
          and(
            eq(propertyDependencies.dependsOnPropertyId, classifierId),
            inArray(
              propertyDependencies.propertyId,
              database
                .select({ id: properties.id })
                .from(properties)
                .where(
                  and(
                    eq(properties.playbookDefinitionId, playbookIds[key]),
                    sql`${properties.tool}->>'type' = ${column}`,
                  ),
                ),
            ),
          ),
        );
    },
    /** Adds a second question to the playbook. */
    addPosition: async (key: TypeKey) => {
      const [playbook] = await database
        .select({ positions: playbookDefinitions.positions })
        .from(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookIds[key]));
      const { positions } = playbook ?? panic("There is no such playbook");
      await database
        .update(playbookDefinitions)
        .set({
          positions: {
            ...positions,
            items: [...positions.items, ...reviewPositions().items],
          },
        })
        .where(eq(playbookDefinitions.id, playbookIds[key]));
    },
    /** Deletes the playbook; its columns stay in the matter. */
    deletePlaybook: async (key: TypeKey) => {
      await database
        .delete(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookIds[key]));
    },
    scopePlaybook: async (key: TypeKey, documentTypeKey: string) => {
      await database
        .update(playbookDefinitions)
        .set({ scope: { documentTypeKey } })
        .where(eq(playbookDefinitions.id, playbookIds[key]));
    },
    createType: async (label: string) =>
      await createDocumentType.handler(
        createTestHandlerContext<
          Parameters<typeof createDocumentType.handler>[0]
        >({ ...context("document-types"), body: { label } }),
      ),
    rename: async (key: TypeKey, label: string) =>
      await renameDocumentType.handler(
        createTestHandlerContext<
          Parameters<typeof renameDocumentType.handler>[0]
        >({
          ...context("document-types"),
          params: { documentTypeId: typeIds[key] },
          body: { label },
        }),
      ),
    /** A rename that left no former name, as every one before the types kept
     *  theirs. */
    renameUnremembered: async (key: TypeKey, label: string) => {
      await database
        .update(documentTypes)
        .set({ label })
        .where(eq(documentTypes.id, typeIds[key]));
    },
    /** Runs `act` while another session is giving a type a name, and commits
     *  that name once `act` waits for it or has ended. */
    whileNaming: async <T>(
      key: TypeKey,
      label: string,
      act: () => Promise<T>,
    ) =>
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { sql: observer } = openClient();
        let acting: Promise<T> | undefined;
        const waited = await db.transaction(async (tx) => {
          await lockDocumentTypeNames(testTransaction(tx), organizationId);
          await tx
            .update(documentTypes)
            .set({ label })
            .where(eq(documentTypes.id, typeIds[key]));
          const [holder] = await tx.execute<{ pid: number }>(
            sql`select pg_backend_pid() as pid`,
          );
          const { pid } = holder ?? panic("The transaction has no session");
          let ended = false;
          acting = act().finally(() => {
            ended = true;
          });
          return await waitForExternalState({
            description: "the second naming waits or ends",
            timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
            read: async () => {
              if (await isBlockingAny(observer, pid)) {
                return "waited" as const;
              }
              return ended ? ("ended" as const) : null;
            },
          });
        });
        return {
          waited: waited === "waited",
          answer: await (acting ?? panic("Nothing was asked meanwhile")),
        };
      }),
    run: async (key: TypeKey, projection: PlaybookRunProjection = "columns") =>
      await runPlaybook.handler(
        createTestHandlerContext<Parameters<typeof runPlaybook.handler>[0]>({
          ...context("playbooks/run"),
          params: { workspaceId, playbookId: playbookIds[key] },
          body: { projection },
        }),
      ),
    runAll: async () =>
      await runApplicable.handler(
        createTestHandlerContext<Parameters<typeof runApplicable.handler>[0]>({
          ...context("playbooks/auto-run"),
          params: { workspaceId },
        }),
      ),
    /** Runs one playbook's columns by themselves, as from their headers. A
     *  start that waited was checked before the matter changed. */
    runColumnsOf: async (key: TypeKey, checked: "now" | "earlier" = "now") => {
      const columns = await database
        .select({ id: properties.id })
        .from(properties)
        .where(eq(properties.playbookDefinitionId, playbookIds[key]));
      const start = checked === "now" ? runColumns : runWaitedColumns;
      return await start.handler(
        createTestHandlerContext<Parameters<typeof runColumns.handler>[0]>({
          ...context("workflow/start"),
          params: { workspaceId },
          body: { propertyIds: columns.map(({ id }) => id) },
        }),
      );
    },
    /** A start that names no column, so it takes every column of the matter. */
    runMatter: async (body: { propertyIds?: [] } = {}) =>
      await runColumns.handler(
        createTestHandlerContext<Parameters<typeof runColumns.handler>[0]>({
          ...context("workflow/start"),
          params: { workspaceId },
          body,
        }),
      ),
    retryCell: async (key: TypeKey, documentName: string) => {
      const [column] = await database
        .select({ id: properties.id })
        .from(properties)
        .where(
          and(
            eq(properties.playbookDefinitionId, playbookIds[key]),
            sql`${properties.tool}->>'type' = 'ai-model'`,
          ),
        );
      const [document] = await database
        .select({ id: entities.id })
        .from(entities)
        .where(
          and(
            eq(entities.workspaceId, workspaceId),
            eq(entities.name, documentName),
          ),
        );
      if (column === undefined || document === undefined) {
        return panic("There is no such cell", { key, documentName });
      }
      // The cell's handler takes no other start, so its queue is replaced here.
      const start = spyOn(workflowQueue, "startWorkflow").mockImplementation(
        startAndRun,
      );
      try {
        return await retryCell.handler(
          createTestHandlerContext<Parameters<typeof retryCell.handler>[0]>({
            ...context("cells/retry"),
            params: { workspaceId },
            body: { entityId: document.id, propertyId: column.id },
          }),
        );
      } finally {
        start.mockRestore();
      }
    },
    deleteColumnsOf: async (key: TypeKey) => {
      await scopedDb(async (tx) => {
        const columns = await tx
          .select({ id: properties.id, tool: properties.tool })
          .from(properties)
          .where(eq(properties.playbookDefinitionId, playbookIds[key]));
        const isVerdict = ({ tool }: (typeof columns)[number]) =>
          tool.type === "playbook-verdict";
        await deletePlaybookColumns({
          tx,
          workspaceId,
          verdictIds: columns.filter(isVerdict).map(({ id }) => id),
          askIds: columns
            .filter((column) => !isVerdict(column))
            .map(({ id }) => id),
        });
      });
    },
    clean: async () => {
      // A column another one reads from cannot be removed before it.
      await database
        .delete(propertyDependencies)
        .where(eq(propertyDependencies.workspaceId, workspaceId));
    },
  };
};

export const withClassifiedMatter = async (
  databaseUrl: string,
  run: (matter: ClassifiedMatter) => Promise<void>,
): Promise<void> => {
  await withContactParties(databaseUrl, async (fixture) => {
    const runState = heldRunStates().store;
    const sorting: Sorting = { typeName: TYPES.lease, meanwhile: null };
    const spies = replaceModel(runState, sorting);
    try {
      const matter = await openMatter(fixture, runState, sorting, databaseUrl);
      try {
        await run(matter);
      } finally {
        await matter.clean();
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
};
