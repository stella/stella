import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  auditLogs,
  libraryCitationOccurrences,
  libraryEditions,
  libraryRevisionParts,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/library/imports/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "an owner imports two chapters in manifest order and the published edition records the decision citation",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { scope, context, organizationId, actorUserId } = actors;
      const { workId, editionId, siblingId } =
        await seedLibraryEditions(actors);
      const introduction =
        "Vzorový komentář, 3. vydání. Uzavření smlouvy předchází jednání stran.";
      const decision =
        "Rozsudek Nejvyššího soudu sp. zn. 25 Cdo 1234/2020 se vztahuje i na tento případ.";
      const chapter = async (text: string) =>
        new Uint8Array(
          await minimalDocx(`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`),
        );
      const first = await chapter(introduction);
      const second = await chapter(decision);
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof create.handler>[0]>({
          ...context(
            role,
            new Request("https://example.test/v1/library/imports/commit", {
              method: "POST",
            }),
          ),
          body: v.parse(create.config.body, {
            files: [
              new File([second], "cases.docx", { type: DOCX_MIME_TYPE }),
              new File([first], "intro.docx", { type: DOCX_MIME_TYPE }),
            ],
            manifestJson: JSON.stringify({
              mode: "append_parts",
              editionId,
              parts: [
                { fileIndex: 1, logicalPartId: "intro", partLabel: "Úvod" },
                {
                  fileIndex: 0,
                  logicalPartId: "cases",
                  partLabel: "Judikatura",
                },
              ],
            }),
          }),
        });
      const sibling = { id: siblingId, activeRevisionId: null };
      const store = startFakeS3();
      try {
        await verify({
          read: async () =>
            await scope(async (tx) => {
              const sections = await tx
                .select({
                  revisionId: librarySections.revisionId,
                  part: librarySections.logicalPartId,
                  text: librarySections.plainText,
                  name: librarySourceFiles.filename,
                  key: librarySourceFiles.objectKey,
                })
                .from(librarySections)
                .innerJoin(
                  librarySourceFiles,
                  eq(librarySections.sourceFileId, librarySourceFiles.id),
                )
                .where(eq(librarySections.organizationId, organizationId))
                .orderBy(librarySections.sectionIndex);
              return {
                editions: new Set(
                  await tx
                    .select({
                      id: libraryEditions.id,
                      activeRevisionId: libraryEditions.activeRevisionId,
                    })
                    .from(libraryEditions)
                    .where(eq(libraryEditions.organizationId, organizationId)),
                ),
                revisions: await tx
                  .select({
                    id: libraryRevisions.id,
                    editionId: libraryRevisions.editionId,
                    parseStatus: libraryRevisions.parseStatus,
                    citationStatus: libraryRevisions.citationStatus,
                  })
                  .from(libraryRevisions)
                  .where(eq(libraryRevisions.organizationId, organizationId)),
                objects: store.objects.size,
                parts: await tx
                  .select({
                    revisionId: libraryRevisionParts.revisionId,
                    part: libraryRevisionParts.logicalPartId,
                    ordinal: libraryRevisionParts.ordinal,
                    name: librarySourceFiles.filename,
                    statedEdition: sql<
                      string | null
                    >`${librarySourceFiles.derivedMetadata} ->> 'editionLabel'`,
                  })
                  .from(libraryRevisionParts)
                  .innerJoin(
                    librarySourceFiles,
                    eq(
                      libraryRevisionParts.sourceFileId,
                      librarySourceFiles.id,
                    ),
                  )
                  .where(
                    eq(libraryRevisionParts.organizationId, organizationId),
                  )
                  .orderBy(libraryRevisionParts.ordinal),
                sections: sections.map(({ key, ...row }) => ({
                  ...row,
                  bytes: store.objects.get(`${envBase.S3_BUCKET}/${key}`)
                    ?.bytes,
                })),
                citations: await tx
                  .select({
                    revisionId: libraryCitationOccurrences.revisionId,
                    part: librarySections.logicalPartId,
                    kind: libraryCitationOccurrences.targetKind,
                    text: libraryCitationOccurrences.rawText,
                  })
                  .from(libraryCitationOccurrences)
                  .innerJoin(
                    librarySections,
                    eq(
                      libraryCitationOccurrences.sectionId,
                      librarySections.id,
                    ),
                  )
                  .where(
                    eq(
                      libraryCitationOccurrences.organizationId,
                      organizationId,
                    ),
                  ),
                events: await tx
                  .select({
                    action: auditLogs.action,
                    resourceType: auditLogs.resourceType,
                    id: auditLogs.resourceId,
                    userId: auditLogs.userId,
                  })
                  .from(auditLogs)
                  .where(eq(auditLogs.organizationId, organizationId))
                  .orderBy(auditLogs.action),
              };
            }),
          before: {
            editions: new Set([
              sibling,
              { id: editionId, activeRevisionId: null },
            ]),
            revisions: [],
            objects: 0,
            parts: [],
            sections: [],
            citations: [],
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          seededIds: [editionId, siblingId, workId],
          createdResponse: {
            idKey: "revisionId",
            expected: (revisionId) => ({
              workId,
              editionId,
              revisionId,
              partCount: 2,
              parseStatus: "ready",
              parseError: null,
              sectionCount: 2,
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
                editionId,
                parseStatus: "ready",
                citationStatus: "ready",
              },
            ],
            objects: 2,
            parts: [
              {
                revisionId,
                part: "intro",
                ordinal: 0,
                name: "intro.docx",
                statedEdition: "3. vydání",
              },
              {
                revisionId,
                part: "cases",
                ordinal: 1,
                name: "cases.docx",
                statedEdition: null,
              },
            ],
            sections: [
              {
                revisionId,
                part: "intro",
                text: introduction,
                name: "intro.docx",
                bytes: first,
              },
              {
                revisionId,
                part: "cases",
                text: decision,
                name: "cases.docx",
                bytes: second,
              },
            ],
            citations: [
              {
                revisionId,
                part: "cases",
                kind: "case_law_decision",
                text: "sp. zn. 25 Cdo 1234/2020",
              },
            ],
            events: [
              AUDIT_ACTION.CREATE,
              AUDIT_ACTION.UPDATE,
              AUDIT_ACTION.UPDATE,
              AUDIT_ACTION.UPDATE,
            ].map((action) => ({
              action,
              resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
              id: editionId,
              userId: actorUserId,
            })),
          }),
        });
      } finally {
        store.stop();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
