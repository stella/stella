import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  libraryCitationOccurrences,
  libraryEditions,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/library/imports/uploads/commits/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { withLibraryImportUpload } from "@/api/tests/helpers/library-import-uploads";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "a commit whose upload is missing stores nothing and the arrived upload becomes the edition's text",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { actorUserId: userId, context, scope } = actors;
      const edition = "3. vydání";
      const decision = "Srov. rozsudek sp. zn. 25 Cdo 1234/2020.";
      await withLibraryImportUpload(
        actors,
        [edition, decision],
        async ({
          editionId,
          file,
          siblingId,
          store,
          upload,
          uploadKey,
          workId,
        }) => {
          const input = (uploaded: ReturnType<typeof upload>) =>
            createTestHandlerContext<Parameters<typeof create.handler>[0]>({
              ...context(
                "owner",
                new Request(
                  "https://example.test/v1/library/imports/uploads/commits",
                  { method: "POST" },
                ),
              ),
              body: v.parse(create.config.body, {
                manifest: {
                  mode: "append_parts",
                  editionId,
                  parts: [
                    {
                      fileIndex: 0,
                      logicalPartId: "cases",
                      partLabel: "Část 1",
                    },
                  ],
                },
                uploads: [uploaded],
              }),
            });
          const uploadObject = `${envBase.S3_BUCKET}/${uploadKey}`;
          const sibling = { id: siblingId, activeRevisionId: null };
          await verify({
            read: async () =>
              await scope(async (tx) => {
                const sections = await tx
                  .select({
                    revisionId: librarySections.revisionId,
                    part: librarySections.logicalPartId,
                    text: librarySections.plainText,
                    name: librarySourceFiles.filename,
                    sha256Hex: librarySourceFiles.sha256Hex,
                    statedEdition: sql<
                      string | null
                    >`${librarySourceFiles.derivedMetadata} ->> 'editionLabel'`,
                    key: librarySourceFiles.objectKey,
                  })
                  .from(librarySections)
                  .innerJoin(
                    librarySourceFiles,
                    eq(librarySections.sourceFileId, librarySourceFiles.id),
                  )
                  .where(eq(librarySections.editionId, editionId));
                return {
                  editions: new Set(
                    await tx
                      .select({
                        id: libraryEditions.id,
                        activeRevisionId: libraryEditions.activeRevisionId,
                      })
                      .from(libraryEditions)
                      .where(eq(libraryEditions.workId, workId)),
                  ),
                  revisions: await tx
                    .select({
                      id: libraryRevisions.id,
                      parseStatus: libraryRevisions.parseStatus,
                      citationStatus: libraryRevisions.citationStatus,
                    })
                    .from(libraryRevisions)
                    .where(eq(libraryRevisions.editionId, editionId)),
                  sections: sections.map(({ key, ...section }) => ({
                    ...section,
                    bytes: store.objects.get(`${envBase.S3_BUCKET}/${key}`)
                      ?.bytes,
                  })),
                  citations: await tx
                    .select({
                      revisionId: libraryCitationOccurrences.revisionId,
                      kind: libraryCitationOccurrences.targetKind,
                      text: libraryCitationOccurrences.rawText,
                    })
                    .from(libraryCitationOccurrences)
                    .where(eq(libraryCitationOccurrences.editionId, editionId)),
                  upload: store.objects.get(uploadObject)?.bytes,
                  objects: store.objects.size,
                  events: await tx
                    .select({
                      action: auditLogs.action,
                      resourceType: auditLogs.resourceType,
                      userId: auditLogs.userId,
                    })
                    .from(auditLogs)
                    .where(eq(auditLogs.resourceId, editionId))
                    .orderBy(auditLogs.action),
                };
              }),
            before: {
              editions: new Set([
                sibling,
                { id: editionId, activeRevisionId: null },
              ]),
              revisions: [],
              sections: [],
              citations: [],
              upload: file.bytes,
              objects: 1,
              events: [],
            },
            refused: input(upload(createSafeId<"libraryImportUpload">())),
            refusal: {
              code: 409,
              response: {
                code: "library_source_empty",
                message: "The library import upload has not arrived.",
                hint: "Reserve a new library import upload, PUT the file to its URL, and retry.",
              },
            },
            retry: input(upload()),
            seededIds: [editionId, siblingId, workId],
            createdResponse: {
              idKey: "revisionId",
              expected: (revisionId) => ({
                workId,
                editionId,
                revisionId,
                partCount: 1,
                parseStatus: "ready",
                parseError: null,
                sectionCount: 1,
                statedLinks: {
                  type: "stored",
                  stated: 0,
                  found: 0,
                  notChecked: 0,
                  notFound: 0,
                },
              }),
            },
            created: (revisionId) => ({
              editions: new Set([
                sibling,
                { id: editionId, activeRevisionId: revisionId },
              ]),
              revisions: [
                {
                  id: revisionId,
                  parseStatus: "ready",
                  citationStatus: "ready",
                },
              ],
              sections: [
                {
                  revisionId,
                  part: "cases",
                  text: `${edition}\n\n${decision}`,
                  name: file.name,
                  sha256Hex: file.sha256Hex,
                  statedEdition: edition,
                  bytes: file.bytes,
                },
              ],
              citations: [
                {
                  revisionId,
                  kind: "case_law_decision",
                  text: "sp. zn. 25 Cdo 1234/2020",
                },
              ],
              upload: file.bytes,
              objects: 2,
              events: [
                AUDIT_ACTION.CREATE,
                AUDIT_ACTION.UPDATE,
                AUDIT_ACTION.UPDATE,
                AUDIT_ACTION.UPDATE,
                AUDIT_ACTION.UPDATE,
              ].map((action) => ({
                action,
                resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
                userId,
              })),
            }),
          });
        },
      );
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
