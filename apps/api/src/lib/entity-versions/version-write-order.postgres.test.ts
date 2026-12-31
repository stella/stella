/**
 * The document worker projects a version's text while other work notes what it
 * derived from the same version. The projection holds the document and then
 * needs the version; each writer here must therefore wait for the document
 * without holding the version.
 */

import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  entities,
  entityVersions,
  extractedContent,
  fields,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { recordEntityVersionDetectedLanguage } from "@/api/lib/document-translation/version-language";
import { computeVersionDiffStats } from "@/api/lib/entity-versions/compute-version-diff";
import * as storedFiles from "@/api/lib/file-scan/stored-file";
import { persistNativeExtractionProjection } from "@/api/lib/search/process-extraction";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: two PostgreSQL sessions write one version through a lock barrier.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;
const pidColumns = { pid: sql<number>`pg_backend_pid()` };
const identity = sql`(SELECT 1) AS backend_identity`;
const backendPid = (rows: { pid: number }[]) =>
  rows.at(0)?.pid ?? panic("Backend identity missing");
const dialect = new PgDialect();
const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

const WRITERS = [
  {
    writer: "word count",
    stored: { diffWordsAdded: 2, diffWordsRemoved: 0, detectedLanguage: null },
  },
  {
    writer: "detected language",
    stored: {
      diffWordsAdded: null,
      diffWordsRemoved: null,
      detectedLanguage: "CS",
    },
  },
] as const;

describe.skipIf(!runPostgresTests)("version writes and the projection", () => {
  test.each(WRITERS)(
    "the $writer and the text projection of one version both land at the first attempt",
    async ({ writer, stored }) => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const setup = openClient({ max: 1 });
          const projector = openClient({ max: 1 });
          const noting = openClient({ max: 1 });
          const organizationId = mintAuthProviderId<"organization">();
          const userId = mintAuthProviderId<"user">();
          const workspaceId = createSafeId<"workspace">();
          const entityId = createSafeId<"entity">();
          const baseVersionId = createSafeId<"entityVersion">();
          const versionId = createSafeId<"entityVersion">();
          const propertyId = createSafeId<"property">();
          const fieldId = createSafeId<"field">();
          const baseFileId = Bun.randomUUIDv7();
          const fileId = Bun.randomUUIDv7();
          const sha256Hex = "a".repeat(64);
          const base = testDocxFile(
            await minimalDocx(paragraph("Rent is due")),
          );
          const revised = testDocxFile(
            await minimalDocx(paragraph("Rent is due every month")),
          );
          const readFile = spyOn(
            storedFiles,
            "readStoredFile",
          ).mockImplementation(
            async ({ key }) =>
              await Promise.resolve(key.includes(fileId) ? revised : base),
          );
          const documentHeld = Promise.withResolvers<undefined>();
          const release = Promise.withResolvers<undefined>();
          try {
            await setup.db.insert(organization).values({
              id: organizationId,
              name: "Version write order",
              slug: organizationId,
              createdAt: dbClock.now(),
            });
            await setup.db.insert(user).values({
              id: userId,
              name: "Version author",
              email: `${userId}@example.test`,
            });
            await setup.db.insert(member).values({
              id: Bun.randomUUIDv7(),
              organizationId,
              userId,
              role: "member",
              createdAt: dbClock.now(),
            });
            await setup.db.insert(workspaces).values({
              id: workspaceId,
              organizationId,
              name: "Version write matter",
              reference: workspaceId,
            });
            await setup.db
              .insert(workspaceMembers)
              .values({ workspaceId, userId });
            await setup.db.insert(entities).values({
              id: entityId,
              workspaceId,
              name: "Agreement",
              kind: "document",
            });
            await setup.db.insert(entityVersions).values([
              { id: baseVersionId, entityId, workspaceId, versionNumber: 1 },
              { id: versionId, entityId, workspaceId, versionNumber: 2 },
            ]);
            await setup.db
              .update(entities)
              .set({ currentVersionId: versionId })
              .where(eq(entities.id, entityId));
            await setup.db.insert(properties).values({
              id: propertyId,
              workspaceId,
              name: "File",
              content: { type: "file", version: 1 },
              tool: { type: "manual-input", version: 1 },
              status: "fresh",
              system: true,
              kinds: ["document"],
            });
            const file = (id: string) => ({
              type: "file" as const,
              version: 1 as const,
              id,
              fileName: "agreement.docx",
              mimeType: DOCX_MIME_TYPE,
              sizeBytes: 10,
              sha256Hex,
              encrypted: false,
              pdfFileId: null,
            });
            await setup.db.insert(fields).values([
              {
                id: createSafeId<"field">(),
                workspaceId,
                entityVersionId: baseVersionId,
                propertyId,
                content: file(baseFileId),
              },
              {
                id: fieldId,
                workspaceId,
                entityVersionId: versionId,
                propertyId,
                content: file(fileId),
              },
            ]);

            const projectorPid = backendPid(
              await projector.db.select(pidColumns).from(identity),
            );
            const notingPid = backendPid(
              await noting.db.select(pidColumns).from(identity),
            );
            // The projection pauses between its document lock and its write.
            const pausing = {
              transaction: async <T>(run: (tx: Transaction) => Promise<T>) =>
                await projector.db.transaction(async (tx) => {
                  const paused = new Proxy(tx, {
                    get: (target, property): unknown =>
                      property === "execute"
                        ? async (
                            statement: Parameters<typeof tx.execute>[0],
                          ) => {
                            const rows = await target.execute(statement);
                            if (
                              typeof statement !== "string" &&
                              dialect
                                .sqlToQuery(statement.getSQL())
                                .sql.includes("FOR UPDATE OF e")
                            ) {
                              documentHeld.resolve(undefined);
                              await release.promise;
                            }
                            return rows;
                          }
                        : Reflect.get(target, property, target),
                  });
                  return await run(paused);
                }),
            };
            const projection = persistNativeExtractionProjection(
              {
                charCount: 23,
                unreadPages: null,
                ...(await encryptContent(
                  organizationId,
                  "Rent is due every month",
                )),
                entityId,
                entityVersionId: versionId,
                fieldId,
                organizationId,
                workspaceId,
                sourceFileId: fileId,
                sourceSha256Hex: sha256Hex,
              },
              pausing,
            );
            const projected = Promise.allSettled([projection]);
            await Promise.race([
              documentHeld.promise,
              projected.then(() =>
                panic("The projection ended before it held the document"),
              ),
            ]);

            const refused: unknown[] = [];
            const scopedDb = createScopedDb(
              markRlsDatabase(noting.db),
              [workspaceId],
              organizationId,
              userId,
            );
            const counting: ScopedDb = async (run) =>
              await scopedDb(run).catch((error: unknown) => {
                refused.push(error);
                throw error;
              });
            const noted = Promise.allSettled([
              writer === "word count"
                ? computeVersionDiffStats({
                    versionId,
                    entityId,
                    scopedDb: counting,
                    workspaceId,
                    organizationId,
                  })
                : recordEntityVersionDetectedLanguage(noting.db, {
                    entityId,
                    entityVersionId: versionId,
                    workspaceId,
                    language: "CS",
                  }).then(() => Result.ok()),
            ]);
            await waitForBlockedPid(setup.sql, {
              waitingPid: notingPid,
              holdingPid: projectorPid,
            });
            release.resolve(undefined);

            expect(await projected).toEqual([
              { status: "fulfilled", value: "persisted" },
            ]);
            expect(await noted).toEqual([
              { status: "fulfilled", value: Result.ok() },
            ]);
            expect(refused).toEqual([]);
            expect(
              await setup.db
                .select({
                  diffWordsAdded: entityVersions.diffWordsAdded,
                  diffWordsRemoved: entityVersions.diffWordsRemoved,
                  detectedLanguage: entityVersions.detectedLanguage,
                })
                .from(entityVersions)
                .where(eq(entityVersions.id, versionId)),
            ).toEqual([stored]);
            expect(
              await setup.db
                .select({ versionId: extractedContent.sourceEntityVersionId })
                .from(extractedContent)
                .where(eq(extractedContent.entityId, entityId)),
            ).toEqual([{ versionId }]);
          } finally {
            release.resolve(undefined);
            readFile.mockRestore();
            await deleteOrganizationsForTest(setup.db, [organizationId]);
            await setup.db.delete(user).where(eq(user.id, userId));
          }
        },
      );
    },
  );
});
