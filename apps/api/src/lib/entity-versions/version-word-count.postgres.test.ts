import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { TransactionRollbackError } from "drizzle-orm/errors";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock, settledWithin } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_PROCESSING_MAX_ATTEMPTS,
  DOCUMENT_PROCESSING_WORKER_KINDS,
} from "@/api/lib/document-processing-contract";
import { processDocumentProcessingRun } from "@/api/lib/document-processing-queue";
import { claimDocumentProcessingAttempt } from "@/api/lib/document-processing-retry";
import { recordEntityVersionDetectedLanguage } from "@/api/lib/document-translation/version-language";
import {
  countDueVersionWords,
  processVersionWordCount,
} from "@/api/lib/entity-versions/version-word-count";
import {
  carryVersionWordCounts,
  readVersionWordCountStates,
  requestVersionWordCount,
} from "@/api/lib/entity-versions/version-word-count-request";
import { PG_ERROR } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const {
  DATABASE_URL: databaseUrl,
  STELLA_RUN_POSTGRES_TESTS: postgresTestGate,
} = process.env;
const runPostgresTests = postgresTestGate === "true";

const COUNTS = { wordsAdded: 3, wordsRemoved: 2 };
const SETTLE_TIMEOUT_MS = 10_000;
const HOUR_MS = 60 * 60 * 1000;
const START_MS = createTestClock().now();

/** The fixture's clock, `hours` after it started. */
const afterHours = (hours: number) => new Date(START_MS + hours * HOUR_MS);

const signal = () => new AbortController().signal;

/** One matter whose documents each have two DOCX versions. */
const seedMatter = async (gatedDb: GatedTestDb) => {
  const db = asTestRaw<typeof rootDb>(gatedDb);
  const organizationId = mintAuthProviderId<"organization">();
  const workspaceId = createSafeId<"workspace">();
  const propertyId = createSafeId<"property">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Word count fixture",
    slug: organizationId,
    createdAt: afterHours(0),
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Word count matter",
    reference: "COUNT",
  });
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

  const addDocument = async () => {
    const entityId = createSafeId<"entity">();
    await db.insert(entities).values({
      id: entityId,
      workspaceId,
      name: "Counted document",
      kind: "document",
    });
    const addVersion = async (versionNumber: number) => {
      const entityVersionId = createSafeId<"entityVersion">();
      const fieldId = createSafeId<"field">();
      const sourceFileId = Bun.randomUUIDv7();
      const sourceSha256Hex = String(versionNumber).repeat(64);
      await db.insert(entityVersions).values({
        id: entityVersionId,
        entityId,
        workspaceId,
        versionNumber,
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
          fileName: "counted.docx",
          mimeType: DOCX_MIME_TYPE,
          sizeBytes: 10,
          encrypted: false,
          pdfFileId: null,
        },
      });
      return { entityVersionId, fieldId, sourceFileId, sourceSha256Hex };
    };
    const first = await addVersion(1);
    const second = await addVersion(2);
    await db
      .update(entities)
      .set({ currentVersionId: second.entityVersionId })
      .where(eq(entities.id, entityId));
    return { entityId, first, second, addVersion };
  };

  const request = async (
    entityId: SafeId<"entity">,
    entityVersionId: SafeId<"entityVersion">,
  ) => {
    await db.transaction(async (tx) => {
      await requestVersionWordCount({
        tx,
        entityId,
        entityVersionId,
        organizationId,
        workspaceId,
      });
    });
  };

  const runsOf = async (entityVersionId: SafeId<"entityVersion">) =>
    await db
      .select()
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.entityVersionId, entityVersionId),
          eq(documentProcessingRuns.kind, "version-word-count"),
        ),
      );

  const read = async (entityVersionId: SafeId<"entityVersion">) => {
    const [version] = await db
      .select({
        added: entityVersions.diffWordsAdded,
        removed: entityVersions.diffWordsRemoved,
      })
      .from(entityVersions)
      .where(eq(entityVersions.id, entityVersionId));
    const states = await readVersionWordCountStates(db, {
      workspaceId,
      versionIds: [entityVersionId],
    });
    return { ...version, state: states.get(entityVersionId) ?? null };
  };

  return {
    db,
    gatedDb,
    organizationId,
    workspaceId,
    addDocument,
    request,
    runsOf,
    read,
    dispose: async () => {
      await deleteOrganizationsForTest(gatedDb, [organizationId]);
    },
  };
};

type Matter = Awaited<ReturnType<typeof seedMatter>>;

const onlyRun = async (
  matter: Matter,
  entityVersionId: SafeId<"entityVersion">,
) => {
  const runs = await matter.runsOf(entityVersionId);
  expect(runs).toHaveLength(1);
  return runs.at(0) ?? panic("Expected one word count run");
};

type SchedulerTickOptions = {
  matter: Matter;
  entityVersionId: SafeId<"entityVersion">;
  at: Date;
};

/** One scheduler tick at `at`, confined to the fixture's own run. */
const tick = async ({ matter, entityVersionId, at }: SchedulerTickOptions) => {
  const own = new Set(
    (await matter.runsOf(entityVersionId)).map(({ id }) => id),
  );
  let processed = 0;
  await countDueVersionWords({
    database: matter.db,
    limit: 100,
    now: at,
    signal: signal(),
    process: async (options) => {
      if (!own.has(options.runId)) {
        return;
      }
      processed += 1;
      await processVersionWordCount({
        ...options,
        now: () => at,
        count: async () => await Promise.resolve(COUNTS),
      });
    },
  });
  return processed;
};

type RefusedWritesOptions = {
  matter: Matter;
  entityVersionId: SafeId<"entityVersion">;
  /** How many writes of the counts the database gives up as a deadlock. */
  refusals: number;
  run: () => Promise<void>;
};

const withDeadlockedWrites = async ({
  matter,
  entityVersionId,
  refusals,
  run,
}: RefusedWritesOptions) => {
  const suffix = Bun.randomUUIDv7().replaceAll("-", "");
  const attempts = sql.identifier(`word_count_attempts_${suffix}`);
  const refuse = sql.identifier(`word_count_refuse_${suffix}`);
  const { db } = matter;
  // A sequence keeps counting across the rolled back attempts.
  await db.execute(sql`CREATE SEQUENCE ${attempts}`);
  await db.execute(
    sql`CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS ${sql.raw(
      `$$ BEGIN IF nextval('word_count_attempts_${suffix}') <= ${refusals} THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '${PG_ERROR.DEADLOCK_DETECTED}'; END IF; RETURN NEW; END $$`,
    )}`,
  );
  await db.execute(
    sql`CREATE TRIGGER ${refuse} BEFORE UPDATE OF diff_words_added ON entity_versions FOR EACH ROW WHEN (NEW.id = ${sql.raw(`'${entityVersionId}'`)}::uuid) EXECUTE FUNCTION ${refuse}()`,
  );
  try {
    await run();
  } finally {
    await db.execute(sql`DROP TRIGGER ${refuse} ON entity_versions`);
    await db.execute(sql`DROP FUNCTION ${refuse}()`);
    await db.execute(sql`DROP SEQUENCE ${attempts}`);
  }
};

const withMatter = async (
  url: string,
  run: (matter: Matter) => Promise<void>,
) =>
  await withGatedTestClients(url, async ({ openClient }) => {
    const matter = await seedMatter(openClient().db);
    try {
      await run(matter);
    } finally {
      await matter.dispose();
    }
  });

if (!databaseUrl || !runPostgresTests) {
  describe.skip("version word counts against Postgres", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("version word counts against Postgres", () => {
    test("a request commits with its version, once, and only where there is something to compare", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, first, second } = await matter.addDocument();
        const abandoned = await rejectionOf(
          matter.db.transaction(async (tx) => {
            await requestVersionWordCount({
              tx,
              entityId,
              entityVersionId: second.entityVersionId,
              organizationId: matter.organizationId,
              workspaceId: matter.workspaceId,
            });
            return tx.rollback();
          }),
        );
        expect(abandoned).toBeInstanceOf(TransactionRollbackError);
        expect(await matter.runsOf(second.entityVersionId)).toEqual([]);

        await matter.request(entityId, first.entityVersionId);
        expect(await matter.runsOf(first.entityVersionId)).toEqual([]);
        expect((await matter.read(first.entityVersionId)).state).toBeNull();

        await matter.request(entityId, second.entityVersionId);
        await matter.request(entityId, second.entityVersionId);
        await onlyRun(matter, second.entityVersionId);
        expect(await matter.read(second.entityVersionId)).toEqual({
          added: null,
          removed: null,
          state: "pending",
        });
      });
    });

    test("a requested count is made by the scheduler, once", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, second } = await matter.addDocument();
        const { entityVersionId } = second;
        await matter.request(entityId, entityVersionId);

        expect(await tick({ matter, entityVersionId, at: afterHours(0) })).toBe(
          1,
        );
        expect(await matter.read(entityVersionId)).toEqual({
          added: COUNTS.wordsAdded,
          removed: COUNTS.wordsRemoved,
          state: "counted",
        });

        expect(
          await tick({
            matter,
            entityVersionId,
            at: afterHours(1),
          }),
        ).toBe(0);
        let counted = false;
        await processVersionWordCount({
          database: matter.db,
          runId: (await onlyRun(matter, entityVersionId)).id,
          signal: signal(),
          count: async () => {
            counted = true;
            return await Promise.resolve(COUNTS);
          },
        });
        expect(counted).toBe(false);
      });
    });

    test("a count lost with its process is claimed again", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, second } = await matter.addDocument();
        const { entityVersionId } = second;
        await matter.request(entityId, entityVersionId);
        const { id } = await onlyRun(matter, entityVersionId);
        await matter.db.transaction(
          async (tx) =>
            await claimDocumentProcessingAttempt({
              database: tx,
              runId: id,
              claimToken: "stopped-process",
              now: afterHours(0),
              kinds: ["version-word-count"],
            }),
        );

        // Still inside the lease: the claim may be alive.
        expect(await tick({ matter, entityVersionId, at: afterHours(0) })).toBe(
          0,
        );
        expect((await matter.read(entityVersionId)).state).toBe("pending");

        await tick({ matter, entityVersionId, at: afterHours(1) });
        await tick({
          matter,
          entityVersionId,
          at: afterHours(2),
        });
        expect((await matter.read(entityVersionId)).state).toBe("counted");
      });
    });

    test("a deadlock on the write is tried again until the count is stored", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, second } = await matter.addDocument();
        const { entityVersionId } = second;
        await matter.request(entityId, entityVersionId);

        await withDeadlockedWrites({
          matter,
          entityVersionId,
          refusals: 1,
          run: async () => {
            await tick({ matter, entityVersionId, at: afterHours(0) });
            const refused = await onlyRun(matter, entityVersionId);
            expect(refused.status).toBe("failed");
            expect(refused.attemptCount).toBe(1);
            expect(refused.nextAttemptAt).not.toBeNull();
            expect(await matter.read(entityVersionId)).toEqual({
              added: null,
              removed: null,
              state: "pending",
            });

            await tick({
              matter,
              entityVersionId,
              at: afterHours(1),
            });
          },
        });

        expect((await onlyRun(matter, entityVersionId)).status).toBe(
          "succeeded",
        );
        expect(await matter.read(entityVersionId)).toEqual({
          added: COUNTS.wordsAdded,
          removed: COUNTS.wordsRemoved,
          state: "counted",
        });
      });
    });

    test("a count that never succeeds ends as failed, not as pending", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, second } = await matter.addDocument();
        const { entityVersionId } = second;
        await matter.request(entityId, entityVersionId);

        await withDeadlockedWrites({
          matter,
          entityVersionId,
          refusals: DOCUMENT_PROCESSING_MAX_ATTEMPTS * 2,
          run: async () => {
            let processed = 0;
            for (
              let round = 0;
              round < DOCUMENT_PROCESSING_MAX_ATTEMPTS * 2;
              round++
            ) {
              // db-await-in-loop: each tick follows the attempt before it
              processed += await tick({
                matter,
                entityVersionId,
                at: afterHours(round),
              });
            }
            expect(processed).toBe(DOCUMENT_PROCESSING_MAX_ATTEMPTS);
          },
        });

        const run = await onlyRun(matter, entityVersionId);
        expect(run.attemptCount).toBe(DOCUMENT_PROCESSING_MAX_ATTEMPTS);
        expect(run.nextAttemptAt).toBeNull();
        expect(await matter.read(entityVersionId)).toEqual({
          added: null,
          removed: null,
          state: "failed",
        });
      });
    });

    test("the document processing worker leaves a count to its own worker", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, second } = await matter.addDocument();
        const { entityVersionId } = second;
        await matter.request(entityId, entityVersionId);
        // The version is no longer current, which cancels a run of that worker.
        await matter.db
          .update(entities)
          .set({ currentVersionId: null })
          .where(eq(entities.id, entityId));

        const { id } = await onlyRun(matter, entityVersionId);
        await processDocumentProcessingRun(matter.db, id, signal());

        expect((await onlyRun(matter, entityVersionId)).status).toBe("queued");
      });
    });

    test("a moved version asks again for the count it still owes", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const source = await matter.addDocument();
        const target = await matter.addDocument();
        const transfers = [
          {
            sourceVersionId: source.second.entityVersionId,
            targetVersionId: target.second.entityVersionId,
          },
        ];
        const carry = async () => {
          await matter.db.transaction(async (tx) => {
            await carryVersionWordCounts({
              tx,
              organizationId: matter.organizationId,
              targetWorkspaceId: matter.workspaceId,
              transfers,
            });
          });
        };

        await carry();
        expect(await matter.runsOf(target.second.entityVersionId)).toEqual([]);

        await matter.request(source.entityId, source.second.entityVersionId);
        await carry();
        const carried = await onlyRun(matter, target.second.entityVersionId);
        expect(carried).toMatchObject({
          entityId: target.entityId,
          status: "queued",
        });
      });
    });

    test("an archived matter keeps its versions as they are", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, second, addVersion } = await matter.addDocument();
        const third = await addVersion(3);
        const archive = async () => {
          await matter.db
            .update(workspaces)
            .set({ status: WORKSPACE_STATUS.archived })
            .where(eq(workspaces.id, matter.workspaceId));
        };
        const outcomeOf = async (entityVersionId: SafeId<"entityVersion">) => {
          const { status, errorCode } = await onlyRun(matter, entityVersionId);
          const { added, removed } = await matter.read(entityVersionId);
          return { added, errorCode, removed, status };
        };
        const kept = {
          added: null,
          errorCode: "workspace_unavailable",
          removed: null,
          status: "cancelled",
        };
        await matter.request(entityId, second.entityVersionId);
        await matter.request(entityId, third.entityVersionId);

        // Archived between the two transactions of a count.
        await processVersionWordCount({
          database: matter.db,
          runId: (await onlyRun(matter, second.entityVersionId)).id,
          signal: signal(),
          count: async () => {
            await archive();
            return COUNTS;
          },
        });
        expect(await outcomeOf(second.entityVersionId)).toEqual(kept);

        // Archived before the count started: its files are not even read.
        let counted = false;
        await processVersionWordCount({
          database: matter.db,
          runId: (await onlyRun(matter, third.entityVersionId)).id,
          signal: signal(),
          count: async () => {
            counted = true;
            return await Promise.resolve(COUNTS);
          },
        });
        expect(counted).toBe(false);
        expect(await outcomeOf(third.entityVersionId)).toEqual(kept);
      });
    });

    test("a version is counted against the predecessor it has when the count is stored", async () => {
      await withMatter(databaseUrl, async (matter) => {
        const { entityId, first, second, addVersion } =
          await matter.addDocument();
        const { entityVersionId } = await addVersion(3);
        await matter.request(entityId, entityVersionId);
        const { id } = await onlyRun(matter, entityVersionId);
        const compared: string[] = [];
        const countWhile = async (meanwhile: () => Promise<void>) => {
          await processVersionWordCount({
            database: matter.db,
            runId: id,
            signal: signal(),
            count: async ({ files }) => {
              compared.push(files.previous.id);
              await meanwhile();
              return COUNTS;
            },
          });
        };
        const withdraw = async (versionId: SafeId<"entityVersion">) => {
          await matter.db
            .update(entityVersions)
            .set({ deletedAt: afterHours(0) })
            .where(eq(entityVersions.id, versionId));
        };

        await countWhile(async () => {
          await withdraw(second.entityVersionId);
        });
        expect(await matter.read(entityVersionId)).toEqual({
          added: null,
          removed: null,
          state: "pending",
        });
        expect((await onlyRun(matter, entityVersionId)).attemptCount).toBe(0);

        await countWhile(async () => {
          await withdraw(first.entityVersionId);
        });
        expect(compared).toEqual([second.sourceFileId, first.sourceFileId]);
        expect(await matter.read(entityVersionId)).toEqual({
          added: null,
          removed: null,
          state: null,
        });
        expect((await onlyRun(matter, entityVersionId)).status).toBe(
          "cancelled",
        );
      });
    });

    test("storing a count takes the version before its run", async () => {
      await withContendingWriters(databaseUrl, async (writers) => {
        const matter = await seedMatter(writers.observer.db);
        try {
          const { entityId, second } = await matter.addDocument();
          const { entityVersionId } = second;
          await matter.request(entityId, entityVersionId);
          const { id } = await onlyRun(matter, entityVersionId);
          await writers.race(async ({ block }) => {
            const started = Promise.withResolvers<undefined>();
            const proceed = Promise.withResolvers<undefined>();
            const counting = processVersionWordCount({
              database: asTestRaw<typeof rootDb>(writers.waiter.db),
              runId: id,
              signal: signal(),
              count: async () => {
                started.resolve(undefined);
                await proceed.promise;
                return COUNTS;
              },
            });
            await settledWithin(started.promise, {
              description: "the count to reach its write",
              timeoutMs: SETTLE_TIMEOUT_MS,
            });
            await writers.holder.db.transaction(async (tx) => {
              await tx
                .select({ id: entityVersions.id })
                .from(entityVersions)
                .where(eq(entityVersions.id, entityVersionId))
                .for("update");
              await block(async () => {
                proceed.resolve(undefined);
                await counting;
              });
              const [run] = await tx
                .select({ id: documentProcessingRuns.id })
                .from(documentProcessingRuns)
                .where(eq(documentProcessingRuns.id, id))
                .for("update");
              expect(run?.id).toBe(id);
            });
          });
          expect((await onlyRun(matter, entityVersionId)).attemptCount).toBe(1);
          expect((await matter.read(entityVersionId)).state).toBe("counted");
        } finally {
          await matter.dispose();
        }
      });
    });

    for (const { label, written, write } of [
      {
        label: "word counts",
        written: "counted",
        write: async (options: {
          matter: Matter;
          waiter: typeof rootDb;
          document: Awaited<ReturnType<Matter["addDocument"]>>;
          started: () => void;
          proceed: Promise<unknown>;
        }) => {
          const { entityVersionId } = options.document.second;
          await options.matter.request(
            options.document.entityId,
            entityVersionId,
          );
          const { id } = await onlyRun(options.matter, entityVersionId);
          await processVersionWordCount({
            database: options.waiter,
            runId: id,
            signal: signal(),
            count: async () => {
              options.started();
              await options.proceed;
              return COUNTS;
            },
          });
          return (await options.matter.read(entityVersionId)).state;
        },
      },
      {
        label: "the detected language",
        written: "CS",
        write: async (options: {
          matter: Matter;
          waiter: typeof rootDb;
          document: Awaited<ReturnType<Matter["addDocument"]>>;
          started: () => void;
          proceed: Promise<unknown>;
        }) => {
          options.started();
          await options.proceed;
          const { entityVersionId } = options.document.second;
          await recordEntityVersionDetectedLanguage(options.waiter, {
            entityId: options.document.entityId,
            entityVersionId,
            workspaceId: options.matter.workspaceId,
            language: "CS",
          });
          const [version] = await options.matter.db
            .select({ language: entityVersions.detectedLanguage })
            .from(entityVersions)
            .where(eq(entityVersions.id, entityVersionId));
          return version?.language;
        },
      },
    ]) {
      test(`writing ${label} waits for a dispatch of the same document`, async () => {
        await withContendingWriters(databaseUrl, async (writers) => {
          const matter = await seedMatter(writers.observer.db);
          try {
            const document = await matter.addDocument();
            const extractionId = createSafeId<"documentProcessingRun">();
            await matter.db.insert(documentProcessingRuns).values({
              id: extractionId,
              organizationId: matter.organizationId,
              workspaceId: matter.workspaceId,
              entityId: document.entityId,
              entityVersionId: document.second.entityVersionId,
              fieldId: document.second.fieldId,
              sourceFileId: document.second.sourceFileId,
              sourceSha256Hex: document.second.sourceSha256Hex,
              kind: "native-extraction",
              processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
              requestSource: "upload",
            });

            await writers.race(async ({ block }) => {
              const started = Promise.withResolvers<undefined>();
              const proceed = Promise.withResolvers<undefined>();
              const writing = write({
                matter,
                waiter: asTestRaw<typeof rootDb>(writers.waiter.db),
                document,
                started: () => {
                  started.resolve(undefined);
                },
                proceed: proceed.promise,
              });
              await settledWithin(started.promise, {
                description: "the version writer to reach its write",
                timeoutMs: SETTLE_TIMEOUT_MS,
              });
              await withAggregateTransaction(
                asTestRaw<typeof rootDb>(writers.holder.db),
                async (tx) => {
                  await withAggregateRowQuery({
                    tx,
                    aggregate: "entity",
                    id: {
                      id: document.entityId,
                      workspaceId: matter.workspaceId,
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
                  await block(async () => {
                    proceed.resolve(undefined);
                    expect(await writing).toBe(written);
                  });
                  // The claim share-locks the version the writer is after.
                  const claimed = await claimDocumentProcessingAttempt({
                    database: tx,
                    runId: extractionId,
                    claimToken: "dispatch",
                    now: afterHours(0),
                    kinds: DOCUMENT_PROCESSING_WORKER_KINDS,
                  });
                  expect(claimed?.id).toBe(extractionId);
                },
              );
            });
          } finally {
            await matter.dispose();
          }
        });
      });
    }
  });
}
