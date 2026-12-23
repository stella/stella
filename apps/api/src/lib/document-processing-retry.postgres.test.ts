import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";

import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import { rejectionOf } from "@stll/property-testing/rejection";

import { organization } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  legalLists,
  organizationSettings,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createAggregateSavepointDatabase,
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_OCR_PROCESSOR_VERSION,
  DOCUMENT_PROCESSING_WORKER_KINDS,
} from "@/api/lib/document-processing-contract";
import {
  createDocumentProcessingReconciliationPhases,
  lockOcrPreference,
  processDocumentProcessingRun,
} from "@/api/lib/document-processing-queue";
import {
  claimDocumentProcessingAttempt,
  deferDocumentProcessingAttempt,
  DOCUMENT_PROCESSING_MAX_ATTEMPTS,
  documentProcessingRetryDelayMs,
  failDocumentProcessingAttempt,
  failExhaustedQueuedRun,
} from "@/api/lib/document-processing-retry";
import { processDocumentDescriptionRun } from "@/api/lib/document-understanding/description-processing";
import type { executeDescriptionRun } from "@/api/lib/document-understanding/description-run";
import {
  composeDocumentStructure,
  DOCUMENT_DESCRIPTION_VERSION,
  DOCUMENT_STRUCTURE_VERSION,
  pdfReading,
} from "@/api/lib/document-understanding/layers";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { executeStructureRun } from "@/api/lib/document-understanding/structure-run";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const {
  DATABASE_URL: databaseUrl,
  STELLA_RUN_POSTGRES_TESTS: postgresTestGate,
} = process.env;
const runPostgresTests = postgresTestGate === "true";

const seedFixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const propertyId = createSafeId<"property">();
  const sourceFileId = Bun.randomUUIDv7();
  const sourceSha256Hex = "a".repeat(64);
  await db.insert(organization).values({
    id: organizationId,
    name: "Retry fixture",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Retry matter",
    reference: "RETRY",
  });
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    name: "Retry document",
    kind: "document",
  });
  await db.insert(entityVersions).values({
    id: entityVersionId,
    entityId,
    workspaceId,
    versionNumber: 1,
  });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await db.insert(fields).values({
    id: fieldId,
    workspaceId,
    entityVersionId,
    propertyId,
    content: {
      type: "file",
      version: 1,
      id: sourceFileId,
      sha256Hex: sourceSha256Hex,
      fileName: "source.pdf",
      mimeType: "application/pdf",
      sizeBytes: 10,
      encrypted: false,
      pdfFileId: null,
    },
  });
  return {
    organizationId,
    workspaceId,
    entityId,
    insertRun: async (
      run: Partial<typeof documentProcessingRuns.$inferInsert> = {},
    ) => {
      const runId = createSafeId<"documentProcessingRun">();
      await db.insert(documentProcessingRuns).values({
        id: runId,
        organizationId,
        workspaceId,
        entityId,
        entityVersionId,
        fieldId,
        sourceFileId,
        sourceSha256Hex,
        kind: "native-extraction",
        processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
        requestSource: "upload",
        ...run,
      });
      return runId;
    },
  };
};

/** What a real extraction records for the file it read. */
const recordTextStructure = async (
  database: Pick<typeof rootDb, "transaction">,
  run: Parameters<typeof recordDocumentStructure>[1]["target"],
) =>
  await recordDocumentStructure(database, {
    source: "native",
    structure: composeDocumentStructure({
      format: "application/pdf",
      maxChars: 1000,
      reading: null,
      text: "Extracted text",
      textIsMarkdown: true,
    }),
    target: {
      entityId: run.entityId,
      entityVersionId: run.entityVersionId,
      fieldId: run.fieldId,
      organizationId: run.organizationId,
      sourceFileId: run.sourceFileId,
      sourceSha256Hex: run.sourceSha256Hex,
      workspaceId: run.workspaceId,
    },
  });

if (!databaseUrl || !runPostgresTests) {
  describe.skip("document retry lifecycle against Postgres", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test.each(["native-extraction", "ocr"] as const)(
    "%s claim and retry use the assigned run and lifecycle columns",
    async (kind) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const fixture = await seedFixture(db);
        const { organizationId } = fixture;
        try {
          const runId = await fixture.insertRun({
            kind,
            processorVersion:
              kind === "ocr"
                ? DOCUMENT_OCR_PROCESSOR_VERSION
                : DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
          });
          if (kind === "ocr") {
            await db.insert(organizationSettings).values({
              organizationId,
              documentProcessingMode: "searchable-text",
            });
          }
          const role = sql.identifier(
            `claim_${Bun.randomUUIDv7().replaceAll("-", "")}`,
          );
          const database = asTestRaw<typeof rootDb>(db);
          // Keep the role, assignment and claim local to this transaction.
          const outcome = await rejectionOf(
            withAggregateTransaction(database, async (tx) => {
              await tx.execute(sql`CREATE ROLE ${role} NOLOGIN`);
              await tx.execute(
                sql`GRANT ${role} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`,
              );
              await tx.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
              await tx.execute(sql`GRANT SELECT, UPDATE (
                status, attempt_count, claimed_at, claimed_by, finished_at,
                next_attempt_at, next_delivery_at, progress_completed,
                progress_total, started_at, updated_at, error_at, error_code,
                error_message
              ) ON public.document_processing_runs TO ${role}`);
              await tx.execute(
                sql`CREATE POLICY ${role} ON public.document_processing_runs
                  TO ${role} USING (id = ${runId}::uuid)`.inlineParams(),
              );
              if (kind === "ocr") {
                await tx.execute(sql`GRANT EXECUTE ON FUNCTION
                  public.stella_lock_ocr_preference(uuid,text) TO ${role}`);
              }
              await tx.execute(sql`SET LOCAL ROLE ${role}`);
              if (kind === "ocr") {
                expect(await lockOcrPreference(tx, runId, organizationId)).toBe(
                  true,
                );
              }
              const claimToken = Bun.randomUUIDv7();
              const now = new Date("2026-12-15T10:00:00Z");
              const claim = await claimDocumentProcessingAttempt({
                database: tx,
                runId,
                claimToken,
                now,
                kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
              });
              expect(claim).toMatchObject({
                status: "running",
                attemptCount: 1,
              });
              const failure = await failDocumentProcessingAttempt({
                document: "out-of-reach",
                database: createAggregateSavepointDatabase(tx),
                runId,
                claimToken,
                errorCode: "processing_failed",
                errorMessage: "Retry fixture",
                now,
              });
              expect(failure).toEqual({
                attemptCount: 1,
                retryScheduled: true,
              });
              tx.rollback();
            }),
          );
          expect(outcome).toBeInstanceOf(TransactionRollbackError);
        } finally {
          await deleteOrganizationsForTest(db, [organizationId]);
        }
      });
    },
  );

  test("reconciliation terminalizes exhausted queued manual runs without consuming a fresh budget", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const exhaustedFixture = await seedFixture(db);
      const eligibleFixture = await seedFixture(db);
      const recording = installRecordingLogger();
      const now = new Date();
      try {
        const exhaustedId = await exhaustedFixture.insertRun({
          kind: "ocr",
          processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
          requestSource: "manual",
          status: "queued",
          attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS,
          nextAttemptAt: new Date(now.getTime() + 60_000),
          nextDeliveryAt: new Date(now.getTime() + 60_000),
        });
        const eligibleId = await eligibleFixture.insertRun({
          kind: "ocr",
          processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
          requestSource: "manual",
          status: "queued",
          attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS - 1,
        });
        const retryPhase =
          createDocumentProcessingReconciliationPhases({
            database: asTestRaw<typeof rootDb>(db),
            broadcastWorkspaceResourceUpdated: () => undefined,
            enqueueDocumentDeadlineScout: async () => undefined,
            enqueueDocumentProcessingRun: async () => undefined,
            indexEntity: async () => undefined,
            now: () => now.getTime(),
            readRepairScanCursor: async () => null,
            readyRepairCursor: async () => undefined,
            repairPassMemo: {
              completedAt: () => null,
              recordCompleted: () => undefined,
            },
            writeRepairScanCursor: async () => true,
          }).find((phase) => phase.name === "retry") ??
          panic("Retry reconciliation phase missing");
        await retryPhase.run();
        const exhausted = (
          await db
            .select()
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, exhaustedId))
        ).at(0);
        expect(exhausted?.status).toBe("failed");
        expect(exhausted?.finishedAt).toEqual(now);
        expect(exhausted?.errorCode).toBe("worker_lease_expired");
        expect(exhausted?.nextAttemptAt).toBeNull();
        expect(exhausted?.nextDeliveryAt).toBeNull();
        expect(exhausted?.attemptCount).toBe(DOCUMENT_PROCESSING_MAX_ATTEMPTS);
        const eligible = (
          await db
            .select()
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, eligibleId))
        ).at(0);
        expect(eligible?.status).toBe("queued");
        expect(eligible?.finishedAt).toBeNull();
        expect(eligible?.attemptCount).toBe(
          DOCUMENT_PROCESSING_MAX_ATTEMPTS - 1,
        );
        await retryPhase.run();
        const exhaustedAfterReplay = (
          await db
            .select()
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, exhaustedId))
        ).at(0);
        expect(exhaustedAfterReplay).toEqual(exhausted);
        expect(
          recording
            .at("ERROR")
            .filter(
              (record) =>
                record.message === "document_processing.run_failed" &&
                record.attributes?.["runId"] === exhaustedId,
            ),
        ).toHaveLength(1);
      } finally {
        recording.restore();
        await deleteOrganizationsForTest(db, [exhaustedFixture.organizationId]);
        await deleteOrganizationsForTest(db, [eligibleFixture.organizationId]);
      }
    });
  });

  test.each(["native-extraction", "ocr"] as const)(
    "%s failures back off, exhaust the attempt budget, and leave healthy work claimable",
    async (kind) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const fixture = await seedFixture(db);
        const healthyFixture = await seedFixture(db);
        const database = asTestRaw<typeof rootDb>(db);
        let now = new Date();
        try {
          const runId = await fixture.insertRun({
            kind,
            processorVersion:
              kind === "ocr"
                ? DOCUMENT_OCR_PROCESSOR_VERSION
                : DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
          });
          const healthyRunId = await healthyFixture.insertRun({
            nextDeliveryAt: new Date(now.getTime() + 60_000),
          });
          const retryPhase =
            createDocumentProcessingReconciliationPhases({
              database,
              broadcastWorkspaceResourceUpdated: () => undefined,
              enqueueDocumentDeadlineScout: async () => undefined,
              enqueueDocumentProcessingRun: async () => undefined,
              indexEntity: async () => undefined,
              now: () => now.getTime(),
              readRepairScanCursor: async () => null,
              readyRepairCursor: async () => undefined,
              repairPassMemo: {
                completedAt: () => null,
                recordCompleted: () => undefined,
              },
              writeRepairScanCursor: async () => true,
            }).find((phase) => phase.name === "retry") ??
            panic("Retry reconciliation phase missing");
          const observedDelays: number[] = [];
          for (
            let attemptCount = 1;
            attemptCount <= DOCUMENT_PROCESSING_MAX_ATTEMPTS;
            attemptCount += 1
          ) {
            const claimToken = Bun.randomUUIDv7();
            const attemptNow = now;
            const claimed = await database.transaction(
              async (tx) =>
                await claimDocumentProcessingAttempt({
                  kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
                  database: tx,
                  runId,
                  claimToken,
                  now: attemptNow,
                }),
            );
            expect(claimed?.attemptCount).toBe(attemptCount);
            expect(
              await database.transaction(
                async (tx) =>
                  await claimDocumentProcessingAttempt({
                    kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
                    database: tx,
                    runId,
                    claimToken: "duplicate",
                    now: attemptNow,
                  }),
              ),
            ).toBeNull();
            const errorMessage = `Permanent extraction failure ${attemptCount}`;
            expect(
              await failDocumentProcessingAttempt({
                document: "lock",
                database,
                runId,
                claimToken,
                errorCode: "processing_failed",
                errorMessage,
                now,
              }),
            ).toEqual({
              attemptCount,
              retryScheduled: attemptCount < DOCUMENT_PROCESSING_MAX_ATTEMPTS,
            });
            const failed = (
              await db
                .select()
                .from(documentProcessingRuns)
                .where(eq(documentProcessingRuns.id, runId))
            ).at(0);
            expect(failed?.status).toBe("failed");
            expect(failed?.errorMessage).toBe(errorMessage);
            if (attemptCount === 1) {
              let healthyExtractions = 0;
              await processDocumentProcessingRun(
                database,
                healthyRunId,
                new AbortController().signal,
                {
                  executeNativeExtraction: async ({
                    database: runDatabase,
                    run: extractedRun,
                  }) => {
                    healthyExtractions += 1;
                    await recordTextStructure(runDatabase, extractedRun);
                    return "persisted";
                  },
                },
              );
              const healthy = (
                await db
                  .select()
                  .from(documentProcessingRuns)
                  .where(eq(documentProcessingRuns.id, healthyRunId))
              ).at(0);
              expect(healthyExtractions).toBe(1);
              expect(healthy?.attemptCount).toBe(1);
              expect(healthy?.status).toBe("succeeded");
            }
            if (attemptCount === DOCUMENT_PROCESSING_MAX_ATTEMPTS) {
              expect(failed?.nextAttemptAt).toBeNull();
              expect(failed?.finishedAt).toEqual(now);
              break;
            }
            const delay = documentProcessingRetryDelayMs(attemptCount);
            observedDelays.push(delay);
            expect(failed?.nextAttemptAt).toEqual(
              new Date(now.getTime() + delay),
            );
            expect(failed?.finishedAt).toBeNull();
            now = new Date(now.getTime() + delay - 1);
            await retryPhase.run();
            const earlyNow = now;
            expect(
              await database.transaction(
                async (tx) =>
                  await claimDocumentProcessingAttempt({
                    kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
                    database: tx,
                    runId,
                    claimToken: "early",
                    now: earlyNow,
                  }),
              ),
            ).toBeNull();
            now = new Date(now.getTime() + 1);
            await retryPhase.run();
          }
          for (const [index, delay] of observedDelays.entries()) {
            if (index > 0) {
              expect(delay).toBeGreaterThan(observedDelays.at(index - 1) ?? 0);
            }
          }
          now = new Date(now.getTime() + 365 * 24 * 60 * 60_000);
          await retryPhase.run();
          expect(
            await database.transaction(
              async (tx) =>
                await claimDocumentProcessingAttempt({
                  kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
                  database: tx,
                  runId,
                  claimToken: "after-exhaustion",
                  now,
                }),
            ),
          ).toBeNull();
          const terminal = (
            await db
              .select()
              .from(documentProcessingRuns)
              .where(eq(documentProcessingRuns.id, runId))
          ).at(0);
          expect(terminal?.attemptCount).toBe(DOCUMENT_PROCESSING_MAX_ATTEMPTS);
          expect(terminal?.status).toBe("failed");
          expect(terminal?.errorMessage).toBe(
            `Permanent extraction failure ${DOCUMENT_PROCESSING_MAX_ATTEMPTS}`,
          );
        } finally {
          await deleteOrganizationsForTest(db, [fixture.organizationId]);
          await deleteOrganizationsForTest(db, [healthyFixture.organizationId]);
        }
      });
    },
  );

  const blockedDeliveries = [
    {
      label: "a queued job backing off",
      run: {
        status: "queued",
        attemptCount: 0,
        nextAttemptAt: new Date(Date.now() + 60 * 60_000),
      },
    },
    {
      label: "a terminal failed job",
      run: {
        status: "failed",
        attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        errorCode: "processing_failed",
        errorMessage: "Permanent failure",
        finishedAt: new Date(),
      },
    },
    {
      label: "a queued job with an exhausted attempt budget",
      run: {
        status: "queued",
        attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS,
      },
    },
    {
      label: "a failed job delivered before retry reconciliation",
      run: {
        status: "failed",
        attemptCount: 1,
        nextAttemptAt: new Date(Date.now() - 1000),
        errorCode: "processing_failed",
        errorMessage: "Scheduled retry",
      },
    },
  ] as const satisfies readonly {
    label: string;
    run: Partial<typeof documentProcessingRuns.$inferInsert>;
  }[];

  test("a run that recorded no file structure does not complete", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedFixture(db);
      const database = asTestRaw<typeof rootDb>(db);
      try {
        const bareRunId = await fixture.insertRun();
        const refusal = await rejectionOf(
          processDocumentProcessingRun(
            database,
            bareRunId,
            new AbortController().signal,
            { executeNativeExtraction: async () => "persisted" },
          ),
        );
        expect(String(refusal)).toContain(
          "completed without its file's structure",
        );
        const bare = (
          await db
            .select()
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, bareRunId))
        ).at(0);
        expect(bare?.status).toBe("failed");
        expect(bare?.finishedAt).toBeNull();

        const recordedRunId = await (await seedFixture(db)).insertRun();
        await processDocumentProcessingRun(
          database,
          recordedRunId,
          new AbortController().signal,
          {
            executeNativeExtraction: async ({
              database: runDatabase,
              run: extractedRun,
            }) => {
              await recordTextStructure(runDatabase, extractedRun);
              return "persisted";
            },
          },
        );
        const recorded = (
          await db
            .select({
              organizationId: documentProcessingRuns.organizationId,
              status: documentProcessingRuns.status,
            })
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, recordedRunId))
        ).at(0);
        expect(recorded?.status).toBe("succeeded");
        if (recorded) {
          await deleteOrganizationsForTest(db, [recorded.organizationId]);
        }
      } finally {
        await deleteOrganizationsForTest(db, [fixture.organizationId]);
      }
    });
  });

  test("a structure run records the file and completes without a deadline scan", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedFixture(db);
      const database = asTestRaw<typeof rootDb>(db);
      try {
        const runId = await fixture.insertRun({
          kind: "structure",
          processorVersion: DOCUMENT_STRUCTURE_VERSION,
          requestSource: "repair",
        });
        let fileReads = 0;
        await processDocumentProcessingRun(
          database,
          runId,
          new AbortController().signal,
          {
            executeStructureRun: async (input) =>
              await executeStructureRun({
                ...input,
                dependencies: {
                  readSource: async () => {
                    fileReads += 1;
                    return testScannedFile({
                      bytes: new TextEncoder().encode("%PDF-1.4").buffer,
                      mimeType: "application/pdf",
                    });
                  },
                  readStructure: async () =>
                    Result.ok(
                      pdfReading({ pageCount: 1, pageHasText: () => true }),
                    ),
                  recordStructure: recordDocumentStructure,
                },
              }),
          },
        );
        const stored = (
          await db
            .select()
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, runId))
        ).at(0);
        expect(stored?.status).toBe("succeeded");
        expect(stored?.deadlineScoutStatus).toBe("not_requested");
        expect(fileReads).toBe(1);
      } finally {
        await deleteOrganizationsForTest(db, [fixture.organizationId]);
      }
    });
  });

  /** Process one description run whose work comes to `outcome`. */
  const processDescriptionRun = async (
    outcome: Awaited<ReturnType<typeof executeDescriptionRun>>,
  ) =>
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedFixture(db);
      const database = asTestRaw<typeof rootDb>(db);
      try {
        const runId = await fixture.insertRun({
          kind: "description",
          processorVersion: DOCUMENT_DESCRIPTION_VERSION,
          requestSource: "manual",
        });
        const [run] = await db
          .select()
          .from(documentProcessingRuns)
          .where(eq(documentProcessingRuns.id, runId));
        await recordTextStructure(
          database,
          run ?? panic("The description run was inserted"),
        );
        await processDocumentDescriptionRun({
          database,
          runId,
          executeDescription: async () => await Promise.resolve(outcome),
        });
        return (
          await db
            .select()
            .from(documentProcessingRuns)
            .where(eq(documentProcessingRuns.id, runId))
        ).at(0);
      } finally {
        await deleteOrganizationsForTest(db, [fixture.organizationId]);
      }
    });

  test("a file that settles with its structure in an active matter is described ahead of a request", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedFixture(db);
      const database = asTestRaw<typeof rootDb>(db);
      try {
        const runId = await fixture.insertRun({
          kind: "structure",
          processorVersion: DOCUMENT_STRUCTURE_VERSION,
          requestSource: "repair",
        });
        const [run] = await db
          .select()
          .from(documentProcessingRuns)
          .where(eq(documentProcessingRuns.id, runId));
        await db.insert(legalLists).values({
          id: createSafeId<"legalList">(),
          workspaceId: run?.workspaceId ?? panic("The run was inserted"),
          name: "Claims",
        });
        await processDocumentProcessingRun(
          database,
          runId,
          new AbortController().signal,
          {
            executeStructureRun: async (input) =>
              await executeStructureRun({
                ...input,
                dependencies: {
                  readSource: async () =>
                    testScannedFile({
                      bytes: new TextEncoder().encode("%PDF-1.4").buffer,
                      mimeType: "application/pdf",
                    }),
                  readStructure: async () =>
                    Result.ok(
                      pdfReading({ pageCount: 1, pageHasText: () => true }),
                    ),
                  recordStructure: recordDocumentStructure,
                },
              }),
          },
        );
        const described = await db
          .select({
            requestedBy: documentProcessingRuns.requestedBy,
            status: documentProcessingRuns.status,
          })
          .from(documentProcessingRuns)
          .where(
            and(
              eq(documentProcessingRuns.organizationId, fixture.organizationId),
              eq(documentProcessingRuns.kind, "description"),
            ),
          );
        expect(described).toEqual([{ requestedBy: null, status: "queued" }]);
      } finally {
        await deleteOrganizationsForTest(db, [fixture.organizationId]);
      }
    });
  });

  test("the processing worker never claims a description run", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedFixture(db);
      try {
        const runId = await fixture.insertRun({
          kind: "description",
          processorVersion: DOCUMENT_DESCRIPTION_VERSION,
          requestSource: "manual",
        });
        await processDocumentProcessingRun(
          asTestRaw<typeof rootDb>(db),
          runId,
          new AbortController().signal,
        );
        const [stored] = await db
          .select()
          .from(documentProcessingRuns)
          .where(eq(documentProcessingRuns.id, runId));
        expect(stored).toMatchObject({
          status: "queued",
          attemptCount: 0,
          claimedBy: null,
        });
      } finally {
        await deleteOrganizationsForTest(db, [fixture.organizationId]);
      }
    });
  });

  test("a description run completes without a deadline scan", async () => {
    const stored = await processDescriptionRun(
      Result.ok({ type: "described" }),
    );
    expect(stored?.status).toBe("succeeded");
    expect(stored?.deadlineScoutStatus).toBe("not_requested");
  });

  test("an exhausted allowance requeues a description run until the period resets", async () => {
    const until = new Date(Date.UTC(2099, 0, 1));
    const stored = await processDescriptionRun(
      Result.ok({ type: "period_exhausted", until }),
    );
    expect(stored).toMatchObject({
      status: "queued",
      // The refused claim gives its attempt back.
      attemptCount: 0,
      claimedBy: null,
      errorCode: ACTION_ADMISSION_CODES.periodExhausted,
      nextAttemptAt: until,
    });
  });

  test("a description run whose file is still being read waits without using an attempt", async () => {
    const stored = await processDescriptionRun(
      Result.ok({ type: "text_pending" }),
    );
    expect(stored).toMatchObject({
      status: "queued",
      attemptCount: 0,
      claimedBy: null,
      errorCode: "text_pending",
    });
    // It is tried again later, once the reading has had time to settle.
    expect(stored?.nextAttemptAt).toBeInstanceOf(Date);
  });

  test("a description run nobody may ask for any more is cancelled", async () => {
    const stored = await processDescriptionRun(Result.ok({ type: "no_actor" }));
    expect(stored).toMatchObject({
      status: "cancelled",
      errorCode: "no_actor",
    });
  });

  test.each(blockedDeliveries)(
    "the worker does not start extraction for $label",
    async ({ run }) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const fixture = await seedFixture(db);
        let extractions = 0;
        try {
          // Each run uses its own live field and exact source fingerprint,
          // so source cancellation cannot conceal an incorrect claim.
          const runId = await fixture.insertRun(run);
          await processDocumentProcessingRun(
            asTestRaw<typeof rootDb>(db),
            runId,
            new AbortController().signal,
            {
              executeNativeExtraction: async () => {
                extractions += 1;
                return "persisted";
              },
            },
          );
          expect(extractions).toBe(0);
          const stored = (
            await db
              .select()
              .from(documentProcessingRuns)
              .where(eq(documentProcessingRuns.id, runId))
          ).at(0);
          expect(stored?.attemptCount).toBe(run.attemptCount);
          expect(stored?.status).toBe(run.status);
        } finally {
          await deleteOrganizationsForTest(db, [fixture.organizationId]);
        }
      });
    },
  );

  type RunWriter = {
    label: string;
    run: Partial<typeof documentProcessingRuns.$inferInsert>;
    settled: string;
    write: (options: {
      database: typeof rootDb;
      runId: SafeId<"documentProcessingRun">;
    }) => Promise<unknown>;
  };

  const RUN_CLAIM_TOKEN = "run-writer";
  const claimedRun = {
    status: "running",
    attemptCount: 1,
    claimedAt: new Date("2026-12-15T10:00:00Z"),
    claimedBy: RUN_CLAIM_TOKEN,
    startedAt: new Date("2026-12-15T10:00:00Z"),
  } as const;

  test.each([
    {
      label: "the claim of a description",
      run: {
        kind: "description",
        processorVersion: DOCUMENT_DESCRIPTION_VERSION,
        requestSource: "manual",
      },
      settled: "cancelled",
      write: async ({ database, runId }) => {
        await processDocumentDescriptionRun({
          database,
          runId,
          executeDescription: async () =>
            await Promise.resolve(Result.ok({ type: "no_actor" as const })),
        });
      },
    },
    {
      label: "a failed attempt",
      run: claimedRun,
      settled: "failed",
      write: async ({ database, runId }) =>
        await failDocumentProcessingAttempt({
          document: "lock",
          database,
          runId,
          claimToken: RUN_CLAIM_TOKEN,
          errorCode: "processing_failed",
          errorMessage: "Lock order fixture",
          now: new Date("2026-12-15T10:01:00Z"),
        }),
    },
    {
      label: "a deferred attempt",
      run: claimedRun,
      settled: "queued",
      write: async ({ database, runId }) =>
        await deferDocumentProcessingAttempt({
          database,
          runId,
          claimToken: RUN_CLAIM_TOKEN,
          errorCode: "text_pending",
          now: new Date("2026-12-15T10:01:00Z"),
          until: new Date("2026-12-15T10:06:00Z"),
        }),
    },
    {
      label: "an exhausted run",
      run: { attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS },
      settled: "failed",
      write: async ({ database, runId }) =>
        await failExhaustedQueuedRun({
          database,
          runId,
          now: new Date("2026-12-15T10:01:00Z"),
        }),
    },
  ] satisfies RunWriter[])(
    "$label waits for a writer that holds the document",
    async ({ run, settled, write }: RunWriter) => {
      await withContendingWriters(
        databaseUrl,
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedFixture(observer.db);
          try {
            const runId = await fixture.insertRun(run);
            await race(async ({ block }) => {
              await withAggregateTransaction(
                asTestRaw<typeof rootDb>(holder.db),
                async (tx) => {
                  await withAggregateRowQuery({
                    tx,
                    aggregate: "entity",
                    id: {
                      id: fixture.entityId,
                      workspaceId: fixture.workspaceId,
                    },
                    mode: "update",
                    select: (lockTx) =>
                      lockTx
                        .select({
                          id: entities.id,
                          workspaceId: entities.workspaceId,
                        })
                        .from(entities),
                  });
                  await block(
                    async () =>
                      await write({
                        database: asTestRaw<typeof rootDb>(waiter.db),
                        runId,
                      }),
                  );
                  // The holder still reaches the run, so nothing waits in a circle.
                  await tx
                    .update(documentProcessingRuns)
                    .set({ updatedAt: new Date("2026-12-15T10:00:30Z") })
                    .where(eq(documentProcessingRuns.id, runId));
                },
              );
            });
            const [stored] = await observer.db
              .select({ status: documentProcessingRuns.status })
              .from(documentProcessingRuns)
              .where(eq(documentProcessingRuns.id, runId));
            expect(stored?.status).toBe(settled);
          } finally {
            await deleteOrganizationsForTest(observer.db, [
              fixture.organizationId,
            ]);
          }
        },
      );
    },
  );
}
