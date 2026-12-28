import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";

import { FOLIO_COLLAB_RECORD_REFUSAL } from "@stll/api-contract/folio-collab";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  DOCUMENT_OP_SCHEMA_VERSION,
  DOCUMENT_OP_TYPES,
  type DocumentBatch,
  ID_LEASE_KINDS,
  INHERIT_RUN_PROPS,
  OP_STORIES,
} from "@stll/docx-core/ops";
import { restoreCanonicalRoomAuthority } from "@stll/folio-core/controller/canonicalRoomAuthority";
import {
  createDocx,
  createEmptyDocument,
  extractDocxText,
  FolioDocxReviewer,
} from "@stll/folio-core/server";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { organization } from "@/api/db/auth-schema";
import {
  entities,
  entityVersions,
  fields,
  folioCollabRoomRecords,
  folioCollabRooms,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { folioCollabRoute } from "@/api/handlers/folio-collab/routes";
import { createHttpApp } from "@/api/http/app";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { materializeFolioCollabRoomRecords } from "@/api/lib/files/folio-collab-room-materialization";
import { resolveFolioCollabServiceRoom } from "@/api/lib/folio-collab-service-room";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { folioCollabBudget } from "@/api/lib/rate-limit/dedicated-budgets";
import {
  type GatedTestDb,
  openGatedTestDatabase,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { serveForTest } from "@/api/tests/helpers/test-server";

import {
  appendFolioCollabRoomRecords,
  FOLIO_COLLAB_RECORDS_MAX_BATCH,
  loadFolioCollabRoomRecords,
} from "./folio-collab-room-records";

const ORIGINAL_TEXT = "The parties agree.";
const FILE_NAME = "Settlement agreement.docx";
const { DATABASE_URL: databaseUrl, STELLA_RUN_POSTGRES_TESTS: postgresGate } =
  process.env;
const testState = createTestState({ file: import.meta.path, config: env });

const refusalOf = (
  result: { status: "ok" } | { status: "error"; error: unknown },
) =>
  result.status === "error" && HandlerError.is(result.error)
    ? result.error
    : panic("Expected the room operation to be refused");

const leaseRecord = (index: number) =>
  ({
    type: "leased",
    grant: {
      actor: `reviewer:${index}`,
      block: {
        kind: ID_LEASE_KINDS.COMMENT,
        start: index * 10 + 1,
        end: index * 10 + 10,
      },
    },
  }) as const;

const seedMatter = async (db: GatedTestDb, seedDocx: ArrayBuffer) => {
  const organizationId = mintAuthProviderId<"organization">();
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fileId = createSafeId<"userFile">();

  await db.transaction(async (tx) => {
    await tx.insert(organization).values({
      id: organizationId,
      name: "Veverka and Mareš",
      slug: organizationId,
      createdAt: new Date("2026-10-14T09:00:00Z"),
    });
    await tx.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "Settlement review",
      reference: workspaceId,
    });
    await tx.insert(entities).values({
      id: entityId,
      workspaceId,
      kind: "document",
      name: "Settlement agreement",
    });
    await tx
      .insert(entityVersions)
      .values({ id: versionId, entityId, workspaceId });
    await tx.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: "Agreement",
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
    await tx.insert(fields).values({
      id: createSafeId<"field">(),
      entityVersionId: versionId,
      workspaceId,
      propertyId,
      content: {
        version: 1,
        type: "file",
        id: fileId,
        fileName: FILE_NAME,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: seedDocx.byteLength,
        encrypted: false,
        sha256Hex: sha256Hex(new Uint8Array(seedDocx)),
        pdfFileId: null,
      },
    });
  });
  return {
    organizationId,
    workspaceId,
    entityId,
    versionId,
    propertyId,
    fileId,
  };
};

type Matter = Awaited<ReturnType<typeof seedMatter>>;

const insertRoom = async (db: GatedTestDb, matter: Matter) => {
  const roomId = createSafeId<"folioCollabRoom">();
  await db.insert(folioCollabRooms).values({
    id: roomId,
    workspaceId: matter.workspaceId,
    entityId: matter.entityId,
    propertyId: matter.propertyId,
    baseVersionId: matter.versionId,
    sourceVersionId: matter.versionId,
    fileName: FILE_NAME,
    yjsSnapshotFileId: createSafeId<"userFile">(),
    docxCheckpointFileId: createSafeId<"userFile">(),
  });
  return (await resolveFolioCollabServiceRoom(roomId, db)).unwrap();
};

if (databaseUrl && postgresGate === "true") {
  describe("folio collaboration room records (Postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl, { max: 4 });
    let seedDocx: ArrayBuffer;
    let matter: Matter;
    let otherMatter: Matter;

    testState.beforeAll(async () => {
      seedDocx = await createDocx(
        createEmptyDocument({ initialText: ORIGINAL_TEXT }),
      );
      matter = await seedMatter(db, seedDocx);
      cleanUp(
        async () =>
          await deleteOrganizationsForTest(db, [matter.organizationId]),
      );
      otherMatter = await seedMatter(db, seedDocx);
      cleanUp(
        async () =>
          await deleteOrganizationsForTest(db, [otherMatter.organizationId]),
      );
    });

    const withRoom = async <T>(
      run: (value: Awaited<ReturnType<typeof insertRoom>>) => Promise<T>,
      roomMatter = matter,
    ): Promise<T> => {
      const room = await insertRoom(db, roomMatter);
      try {
        return await run(room);
      } finally {
        await db
          .delete(folioCollabRooms)
          .where(eq(folioCollabRooms.id, room.roomId));
      }
    };

    test("fences stale holders even when they replay a committed append", async () => {
      await withRoom(async (value) => {
        const first = (
          await loadFolioCollabRoomRecords(value, "takeOver")
        ).unwrap();
        const append = {
          value,
          term: first.term,
          fromSeq: 0,
          records: [leaseRecord(0)],
        };
        expect((await appendFolioCollabRoomRecords(append)).unwrap()).toEqual({
          nextSeq: 1,
        });
        const successor = (
          await loadFolioCollabRoomRecords(value, "takeOver")
        ).unwrap();
        expect(successor.term).toBe(first.term + 1);
        expect(successor.records).toEqual(append.records);
        const stale = await appendFolioCollabRoomRecords(append);
        expect(refusalOf(stale)).toMatchObject({
          code: FOLIO_COLLAB_RECORD_REFUSAL.staleTerm,
          status: 409,
          hint: "Step down and stop serving the room.",
        });
      });
    });

    test("only the current term may append after two simultaneous takeovers", async () => {
      await withRoom(async (value) => {
        const holders = await Promise.all([
          loadFolioCollabRoomRecords(value, "takeOver"),
          loadFolioCollabRoomRecords(value, "takeOver"),
        ]);
        const candidates = holders.map((holder, index) => ({
          term: holder.unwrap().term,
          records: [leaseRecord(index)],
        }));
        const outcomes = await Promise.all(
          candidates.map(async (candidate) => ({
            candidate,
            result: await appendFolioCollabRoomRecords({
              value,
              fromSeq: 0,
              ...candidate,
            }),
          })),
        );
        const current = Math.max(...candidates.map(({ term }) => term));
        for (const { candidate, result } of outcomes) {
          if (candidate.term === current) {
            expect(result.unwrap()).toEqual({ nextSeq: 1 });
          } else {
            expect(refusalOf(result)).toMatchObject({
              code: FOLIO_COLLAB_RECORD_REFUSAL.staleTerm,
              status: 409,
            });
          }
        }
        expect(new Set(candidates.map(({ term }) => term)).size).toBe(2);
        expect(
          (await loadFolioCollabRoomRecords(value, "takeOver")).unwrap()
            .records,
        ).toHaveLength(1);
      });
    });

    test("rejects gaps, changed replays, overlaps and malformed batches without partial writes", async () => {
      await withRoom(async (value) => {
        const { term } = (
          await loadFolioCollabRoomRecords(value, "takeOver")
        ).unwrap();
        const append = async (fromSeq: number, records: readonly unknown[]) =>
          await appendFolioCollabRoomRecords({ value, term, fromSeq, records });
        const firstBatch = [leaseRecord(0), leaseRecord(1)];
        expect(refusalOf(await append(0, []))).toMatchObject({
          status: 400,
          code: FOLIO_COLLAB_RECORD_REFUSAL.emptyBatch,
        });
        const gap = await append(1, firstBatch);
        expect(refusalOf(gap)).toMatchObject({
          status: 409,
          code: FOLIO_COLLAB_RECORD_REFUSAL.seqConflict,
        });
        const malformed = await append(0, [
          leaseRecord(0),
          { type: "sequenced" },
        ]);
        expect(refusalOf(malformed)).toMatchObject({
          status: 422,
          code: FOLIO_COLLAB_RECORD_REFUSAL.invalidRecord,
        });
        expect((await append(0, firstBatch)).unwrap()).toEqual({ nextSeq: 2 });
        expect((await append(2, [leaseRecord(2)])).unwrap()).toEqual({
          nextSeq: 3,
        });
        expect((await append(0, firstBatch)).unwrap()).toEqual({ nextSeq: 2 });
        const changed = await append(0, [leaseRecord(0), leaseRecord(3)]);
        expect(refusalOf(changed)).toMatchObject({
          status: 409,
          code: FOLIO_COLLAB_RECORD_REFUSAL.seqConflict,
        });
        const overlap = await append(2, [leaseRecord(2), leaseRecord(3)]);
        expect(refusalOf(overlap)).toMatchObject({
          status: 409,
          code: FOLIO_COLLAB_RECORD_REFUSAL.seqConflict,
        });
        expect(
          (await loadFolioCollabRoomRecords(value, "takeOver")).unwrap()
            .records,
        ).toEqual([...firstBatch, leaseRecord(2)]);
      });
    });

    test("scopes writes to the resolved room, workspace and organization", async () => {
      await withRoom(async (value) => {
        await withRoom(async (other) => {
          const { term } = (
            await loadFolioCollabRoomRecords(value, "takeOver")
          ).unwrap();
          for (const mismatched of [
            { ...value, organizationId: other.organizationId },
            { ...value, workspaceId: other.workspaceId },
            { ...value, roomId: other.roomId },
          ]) {
            expect(
              refusalOf(
                await loadFolioCollabRoomRecords(mismatched, "takeOver"),
              ).status,
            ).toBe(404);
            expect(
              refusalOf(
                await appendFolioCollabRoomRecords({
                  value: mismatched,
                  term,
                  fromSeq: 0,
                  records: [leaseRecord(0)],
                }),
              ).status,
            ).toBe(404);
          }
          expect(
            (
              await appendFolioCollabRoomRecords({
                value,
                term,
                fromSeq: 0,
                records: [leaseRecord(0)],
              })
            ).unwrap().nextSeq,
          ).toBe(1);

          const userId = mintAuthProviderId<"user">();
          const ownDb = createScopedDb(
            markRlsDatabase(db),
            [value.workspaceId],
            value.organizationId,
            userId,
          );
          const otherDb = createScopedDb(
            markRlsDatabase(db),
            [other.workspaceId],
            other.organizationId,
            userId,
          );
          expect(
            await ownDb(
              async (tx) =>
                await tx
                  .select({ roomId: folioCollabRoomRecords.roomId })
                  .from(folioCollabRoomRecords),
            ),
          ).toEqual([{ roomId: value.roomId }]);
          expect(
            await otherDb(
              async (tx) =>
                await tx
                  .select({ roomId: folioCollabRoomRecords.roomId })
                  .from(folioCollabRoomRecords),
            ),
          ).toEqual([]);
          expect(
            (await loadFolioCollabRoomRecords(other, "takeOver")).unwrap(),
          ).toMatchObject({ term: 1, records: [] });
        }, otherMatter);
      });
    });

    test("the service endpoints return the seed and log and expose the holder fence", async () => {
      await withRoom(async (value) => {
        const fakeS3 = startFakeS3();
        const serviceToken = Bun.randomUUIDv7();
        testState.setConfig("STELLA_COLLAB_SERVICE_TOKEN", serviceToken);
        const app = serveForTest(
          createHttpApp({
            routes: folioCollabRoute.map((entry) => ({
              ...entry,
              middleware: entry.middleware.filter(
                (stage) => stage !== folioCollabBudget,
              ),
            })),
            middleware: [errorBoundary],
          }),
        );
        const request = async (
          operation: "take-over" | "append",
          body: object,
        ) =>
          await app.fetch(
            new Request(
              `http://localhost/folio-collab-rooms/records/${operation}`,
              {
                method: "POST",
                headers: {
                  authorization: `Bearer ${serviceToken}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ ...body, roomId: value.roomId }),
              },
            ),
          );
        try {
          fakeS3.put(
            envBase.S3_BUCKET,
            createFileKey({
              organizationId: matter.organizationId,
              workspaceId: matter.workspaceId,
              fileId: matter.fileId,
              mimeType: DOCX_MIME_TYPE,
            }),
            new Uint8Array(seedDocx),
            DOCX_MIME_TYPE,
          );
          const first = await request("take-over", {});
          expect(first.status).toBe(200);
          const seedDocxBase64 = Buffer.from(seedDocx).toBase64();
          expect(await first.json()).toEqual({
            term: 1,
            records: [],
            seedDocxBase64,
          });

          const payload = { term: 1, fromSeq: 0, records: [leaseRecord(0)] };
          const emptyPayload = { ...payload, records: [] };
          const expectEmptyBatchRefusal = async () => {
            const response = await request("append", emptyPayload);
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({
              code: FOLIO_COLLAB_RECORD_REFUSAL.emptyBatch,
              hint: "Skip the append when there are no records, or send a nonempty batch.",
            });
          };
          await expectEmptyBatchRefusal();
          const appended = await request("append", payload);
          expect(appended.status).toBe(200);
          expect(await appended.json()).toEqual({ nextSeq: 1 });
          await expectEmptyBatchRefusal();

          const successor = await request("take-over", {});
          expect(successor.status).toBe(200);
          expect(await successor.json()).toEqual({
            term: 2,
            records: payload.records,
            seedDocxBase64,
          });
          const stale = await request("append", payload);
          expect(stale.status).toBe(409);
          expect(await stale.json()).toMatchObject({
            code: FOLIO_COLLAB_RECORD_REFUSAL.staleTerm,
            hint: "Step down and stop serving the room.",
          });
        } finally {
          fakeS3.stop();
          await app.stop();
        }
      });
    });

    test("restores real authority submissions and materializes them to DOCX", async () => {
      await withRoom(async (value) => {
        const fakeS3 = startFakeS3();
        try {
          const { term, seedKey } = (
            await loadFolioCollabRoomRecords(value, "takeOver")
          ).unwrap();
          expect(seedKey).toBe(
            createFileKey({
              organizationId: matter.organizationId,
              workspaceId: matter.workspaceId,
              fileId: matter.fileId,
              mimeType: DOCX_MIME_TYPE,
            }),
          );
          fakeS3.put(
            envBase.S3_BUCKET,
            seedKey,
            new Uint8Array(seedDocx),
            DOCX_MIME_TYPE,
          );
          const { document } = await FolioDocxReviewer.openRoomBase(seedDocx);
          const paragraph = document.package.document.content.at(0);
          if (paragraph?.type !== "paragraph" || !paragraph.paraId) {
            panic("The room base must contain its canonical paragraph ID");
          }
          const authority = restoreCanonicalRoomAuthority({
            document,
            records: [],
          }).unwrap();
          const actors = ["reviewer", "author"];
          const grants = actors.flatMap((actor) => {
            const lease = authority.grantIdLease(actor);
            lease.answer.unwrap();
            return lease.records;
          });
          const sent: DocumentBatch[] = [];
          let offset = ORIGINAL_TEXT.length;
          let fromSeq = (
            await appendFolioCollabRoomRecords({
              value,
              term,
              fromSeq: 0,
              records: grants,
            })
          ).unwrap().nextSeq;
          const additions = [" Payment is due.", " Delivery follows."];
          for (const [index, addition] of additions.entries()) {
            const batch = {
              schema: DOCUMENT_OP_SCHEMA_VERSION,
              actor: actors[index] ?? panic("Missing editor"),
              opId: `settlement-review-${index}`,
              baseRev: authority.headRev,
              ops: [
                {
                  type: DOCUMENT_OP_TYPES.INSERT_TEXT,
                  at: {
                    story: OP_STORIES.MAIN,
                    blockId: paragraph.paraId,
                    offset,
                  },
                  text: addition,
                  runProps: INHERIT_RUN_PROPS,
                },
              ],
            } as const satisfies DocumentBatch;
            sent.push(batch);
            const submission = authority.submit(batch);
            expect(submission.answer).toMatchObject({
              type: "ack",
              rev: index + 1,
            });
            const appended = await appendFolioCollabRoomRecords({
              value,
              term,
              fromSeq,
              records: submission.records,
            });
            fromSeq = appended.unwrap().nextSeq;
            offset += addition.length;
          }
          const takeover = (
            await loadFolioCollabRoomRecords(value, "takeOver")
          ).unwrap();
          const successor = restoreCanonicalRoomAuthority({
            document,
            records: takeover.records,
          }).unwrap();
          // A new holder must acknowledge redelivery even after a different
          // editor has advanced the journal since the first commit.
          for (const [index, batch] of sent.entries()) {
            const replay = successor.submit(batch);
            expect(replay.answer).toMatchObject({
              type: "ack",
              rev: index + 1,
            });
            expect(replay.records).toEqual([]);
          }
          expect(successor.headRev).toBe(2);
          expect(successor.headRev).toBe(authority.headRev);
          expect(successor.journal).toEqual(authority.journal);
          const materialized = (
            await materializeFolioCollabRoomRecords(value)
          ).unwrap();
          const extracted = await extractDocxText(materialized);
          expect(extracted.paragraphs.map(({ text }) => text)).toContain(
            ORIGINAL_TEXT + additions.join(""),
          );
        } finally {
          fakeS3.stop();
        }
      });
    });

    test("append query count stays fixed as room history grows", async () => {
      const measure = async (historySize: number) =>
        await withRoom(async (value) => {
          const { term } = (
            await loadFolioCollabRoomRecords(value, "takeOver")
          ).unwrap();
          const history = Array.from({ length: historySize }, (_, index) =>
            leaseRecord(index),
          );
          (
            await appendFolioCollabRoomRecords({
              value,
              term,
              fromSeq: 0,
              records: history,
            })
          ).unwrap();
          return await runWithQueryCounter(async (counter) => {
            const result = await appendFolioCollabRoomRecords({
              value,
              term,
              fromSeq: historySize,
              records: [leaseRecord(historySize)],
            });
            expect(result.unwrap()).toEqual({ nextSeq: historySize + 1 });
            return {
              statements: counter.count,
              transactionRoundTrips: counter.transactions,
            };
          });
        });
      const small = await measure(10);
      expect(small.statements).toBeGreaterThan(0);
      expect(small.transactionRoundTrips).toBe(2); // BEGIN and COMMIT
      expect(await measure(100)).toEqual(small);
    });

    test("takeover returns ordered records across database pages", async () => {
      await withRoom(async (value) => {
        const { term } = (
          await loadFolioCollabRoomRecords(value, "takeOver")
        ).unwrap();
        const firstPage = Array.from(
          { length: FOLIO_COLLAB_RECORDS_MAX_BATCH },
          (_, i) => leaseRecord(i),
        );
        const last = leaseRecord(firstPage.length);
        const first = await appendFolioCollabRoomRecords({
          value,
          term,
          fromSeq: 0,
          records: firstPage,
        });
        const second = await appendFolioCollabRoomRecords({
          value,
          term,
          fromSeq: first.unwrap().nextSeq,
          records: [last],
        });
        expect(second.unwrap().nextSeq).toBe(firstPage.length + 1);
        expect(
          (await loadFolioCollabRoomRecords(value, "takeOver")).unwrap()
            .records,
        ).toEqual([...firstPage, last]);
      });
    });

    // timeout: The property can run hundreds of transactions against local Postgres.
    test("interleaved appends only store contiguous sequence numbers under the current term", async () => {
      await assertProperty(
        "interleaved appends only store contiguous sequence numbers under the current term",
        fc.asyncProperty(
          fc.array(
            fc.oneof(
              fc.constant({ type: "takeOver" } as const),
              fc.record({
                type: fc.constant("append" as const),
                holderAge: fc.nat(2),
                fromSeqOffset: fc.integer({ min: -2, max: 2 }),
                count: fc.integer({ min: 1, max: 3 }),
              }),
            ),
            { minLength: 1, maxLength: 24 },
          ),
          async (steps) => {
            await withRoom(async (value) => {
              let currentTerm = (
                await loadFolioCollabRoomRecords(value, "takeOver")
              ).unwrap().term;
              const expectedRows: {
                seq: number;
                term: number;
                record: ReturnType<typeof leaseRecord>;
              }[] = [];

              for (const [index, step] of steps.entries()) {
                if (step.type === "takeOver") {
                  const loaded = (
                    await loadFolioCollabRoomRecords(value, "takeOver")
                  ).unwrap();
                  expect(loaded.term).toBe(++currentTerm);
                  expect(loaded.records).toEqual(
                    expectedRows.map(({ record }) => record),
                  );
                  continue;
                }
                const term = Math.max(0, currentTerm - step.holderAge);
                const fromSeq = Math.max(
                  0,
                  expectedRows.length + step.fromSeqOffset,
                );
                const records = Array.from({ length: step.count }, (_, i) =>
                  leaseRecord(index * 3 + i),
                );
                const result = await appendFolioCollabRoomRecords({
                  value,
                  term,
                  fromSeq,
                  records,
                });
                if (term !== currentTerm) {
                  expect(refusalOf(result).code).toBe(
                    FOLIO_COLLAB_RECORD_REFUSAL.staleTerm,
                  );
                } else if (fromSeq !== expectedRows.length) {
                  expect(refusalOf(result).code).toBe(
                    FOLIO_COLLAB_RECORD_REFUSAL.seqConflict,
                  );
                } else {
                  expect(result.unwrap().nextSeq).toBe(
                    fromSeq + records.length,
                  );
                  expectedRows.push(
                    ...records.map((record, i) => ({
                      seq: fromSeq + i,
                      term,
                      record,
                    })),
                  );
                }
              }

              const stored = await db
                .select({
                  seq: folioCollabRoomRecords.seq,
                  term: folioCollabRoomRecords.term,
                  record: folioCollabRoomRecords.record,
                })
                .from(folioCollabRoomRecords)
                .where(eq(folioCollabRoomRecords.roomId, value.roomId))
                .orderBy(folioCollabRoomRecords.seq);
              expect(stored).toEqual(expectedRows);
            });
          },
        ),
        { numRuns: 32 },
      );
    }, 30_000);
  });
} else {
  describe.skip("folio collaboration room records (Postgres)", () => {
    test("requires the local Postgres test runner", () => {
      expect(Boolean(databaseUrl) && postgresGate === "true").toBe(false);
    });
  });
}
