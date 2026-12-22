import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
} from "@stll/api-contract/mime-types";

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
  "an owner imports a Markdown and a DOCX chapter in manifest order and the published edition records the stated and the detected citation",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { scope, context, organizationId, actorUserId } = actors;
      const { workId, editionId, siblingId } =
        await seedLibraryEditions(actors);
      const introduction =
        "Vzorový komentář. Uzavření smlouvy předchází jednání stran.";
      const statedAddress = "http://data.europa.eu/eli/reg/2090/1/oj";
      const decision =
        "Rozsudek Nejvyššího soudu sp. zn. 25 Cdo 1234/2020 se vztahuje i na tento případ.";
      const first = new TextEncoder().encode(
        `---\nedition: 3. vydání\n---\n\n${introduction.replace("jednání stran", (text) => `[${text}](${statedAddress})`)}\n`,
      );
      const second = new Uint8Array(
        await minimalDocx(`<w:p><w:r><w:t>${decision}</w:t></w:r></w:p>`),
      );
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
              new File([first], "intro.md", { type: MARKDOWN_MIME_TYPE }),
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
                    origin: libraryCitationOccurrences.origin,
                    reason: libraryCitationOccurrences.resolutionReason,
                    statedAddress: libraryCitationOccurrences.statedAddress,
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
                  )
                  .orderBy(librarySections.sectionIndex),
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
              statedLinks: {
                type: "stored",
                stated: 1,
                found: 0,
                notChecked: 1,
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
                name: "intro.md",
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
                name: "intro.md",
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
                part: "intro",
                kind: "statute_provision",
                text: "jednání stran",
                origin: "stated",
                reason: "not_checked",
                statedAddress,
              },
              {
                revisionId,
                part: "cases",
                kind: "case_law_decision",
                text: "sp. zn. 25 Cdo 1234/2020",
                origin: "detected",
                reason: null,
                statedAddress: null,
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

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "importing a Markdown book as a new edition",
  () => {
    test("keeps the act and the day the file states, and an unreadable file stores nothing", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] || panic("Missing Postgres test database");
      await withLibraryActors(databaseUrl, async (actors) => {
        const { scope, context, organizationId } = actors;
        const { workId, primaryActEli } = await seedLibraryEditions(actors);
        const commit = async (text: string) =>
          await create.handler(
            createTestHandlerContext<Parameters<typeof create.handler>[0]>({
              ...context(
                "owner",
                new Request("https://example.test/v1/library/imports/commit", {
                  method: "POST",
                }),
              ),
              body: v.parse(create.config.body, {
                files: new File([text], "kniha.md", {
                  type: MARKDOWN_MIME_TYPE,
                }),
                manifestJson: JSON.stringify({
                  mode: "new_edition",
                  workId,
                  parts: [
                    {
                      fileIndex: 0,
                      logicalPartId: "kniha",
                      partLabel: "Kniha",
                    },
                  ],
                }),
              }),
            }),
          );
        const importEdition = async (commentsOn: string) => {
          const { editionId } = v.parse(
            v.object({ editionId: v.string() }),
            await commit(
              `---\ncomments-on: ${commentsOn}\nlaw-as-of: 2091-01-01\n---\n\n# § 1 Úvod\n`,
            ),
          );
          const [edition] = await scope(
            async (tx) =>
              await tx
                .select({
                  override: libraryEditions.primaryActEliOverride,
                  editorialCutoffDate: libraryEditions.editorialCutoffDate,
                })
                .from(libraryEditions)
                .where(
                  and(
                    eq(libraryEditions.organizationId, organizationId),
                    sql`${libraryEditions.id} = ${editionId}`,
                  ),
                ),
          );
          return edition;
        };
        const store = startFakeS3();
        try {
          expect(
            await importEdition("https://www.e-sbirka.cz/eli/cz/sb/2090/12"),
          ).toEqual({
            override: "eli/cz/sb/2090/12",
            editorialCutoffDate: "2091-01-01",
          });
          expect(
            await importEdition(`https://www.e-sbirka.cz/${primaryActEli}`),
          ).toEqual({ override: null, editorialCutoffDate: "2091-01-01" });
          const editionCount = async () =>
            (
              await scope(
                async (tx) =>
                  await tx
                    .select({ id: libraryEditions.id })
                    .from(libraryEditions)
                    .where(eq(libraryEditions.organizationId, organizationId)),
              )
            ).length;
          const before = await editionCount();
          await commit("---\ntitle: Kniha\n---\n");
          expect(await editionCount()).toBe(before);
        } finally {
          store.stop();
        }
      });
    });
  },
);
