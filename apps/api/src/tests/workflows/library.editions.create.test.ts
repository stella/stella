import { panic } from "better-result";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import {
  libraryCitationOccurrences,
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  librarySections,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/library/editions/create";
import { toSafeId } from "@/api/lib/branded-types";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryImportPreview } from "@/api/tests/helpers/library-import-previews";
import { libraryActor } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "a refused edition leaves the library as it was, and the retry publishes the book with its stated link",
  async (verify, rls) => {
    const editionLabel = "4. vydání";
    const lawAsOf = "2091-01-01";
    const filename = "louky.md";
    const euAct = "http://data.europa.eu/eli/reg/2090/1/oj";
    const czechAct = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";
    const bookLinkedTo = (address: string) =>
      new TextEncoder().encode(
        `# Louky\n\nTráva roste podle [nařízení](${address}).\n`,
      );
    const { testDb } = rls;
    const {
      organizationId,
      userId,
      context: actor,
      eventsOf,
    } = libraryActor(rls);
    await withLibraryImportPreview(
      rls,
      async ({ context, workId, editionId, siblingId, store }) => {
        const input = (bytes: Uint8Array<ArrayBuffer>) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context("owner"),
            audit: actor({
              role: "owner",
              method: "POST",
              route: "/v1/library/works/:workId/editions",
            }).audit,
            params: { workId },
            body: v.parse(create.config.body, {
              editionLabel,
              editorialCutoffDate: lawAsOf,
              source: new File([bytes], filename, { type: MARKDOWN_MIME_TYPE }),
            }),
          });
        const read = async () => {
          const editions = await testDb
            .select({
              id: libraryEditions.id,
              label: libraryEditions.editionLabel,
              lawAsOf: libraryEditions.editorialCutoffDate,
              objectKey: libraryEditions.sourceObjectKey,
              publishedRevision: libraryRevisions.revisionNumber,
            })
            .from(libraryEditions)
            .leftJoin(
              libraryRevisions,
              eq(libraryRevisions.id, libraryEditions.activeRevisionId),
            )
            .where(eq(libraryEditions.organizationId, organizationId));
          return {
            editions: new Set(
              editions.map(({ objectKey, ...edition }) => {
                const source = store.objects.get(
                  `${envBase.S3_BUCKET}/${objectKey}`,
                );
                return {
                  ...edition,
                  source: source === undefined ? null : sha256Hex(source.bytes),
                };
              }),
            ),
            revisions: await testDb
              .select({
                editionId: libraryRevisions.editionId,
                parseStatus: libraryRevisions.parseStatus,
                citationStatus: libraryRevisions.citationStatus,
              })
              .from(libraryRevisions)
              .where(eq(libraryRevisions.organizationId, organizationId)),
            jobs: await testDb
              .select({
                editionId: libraryIngestionJobs.editionId,
                status: libraryIngestionJobs.status,
              })
              .from(libraryIngestionJobs)
              .where(eq(libraryIngestionJobs.organizationId, organizationId)),
            sections: await testDb
              .select({
                editionId: librarySections.editionId,
                title: librarySections.title,
                text: librarySections.plainText,
              })
              .from(librarySections)
              .where(eq(librarySections.organizationId, organizationId)),
            links: await testDb
              .select({
                editionId: libraryCitationOccurrences.editionId,
                text: libraryCitationOccurrences.rawText,
                address: libraryCitationOccurrences.statedAddress,
                reason: libraryCitationOccurrences.resolutionReason,
              })
              .from(libraryCitationOccurrences)
              .where(
                eq(libraryCitationOccurrences.organizationId, organizationId),
              ),
            objects: store.objects.size,
            events: Map.groupBy(
              await eventsOf(editions.map(({ id }) => id)),
              ({ action }) => action,
            ),
          };
        };
        const before = await read();
        deepStrictEqual(
          before.editions,
          new Set(
            [editionId, siblingId].map((id, index) => ({
              id,
              label: String(index + 1),
              lawAsOf: null,
              publishedRevision: null,
              source: null,
            })),
          ),
        );

        // No time is left to read the law the book links to.
        const unchecked = await runWithinRequestLatencyBudget(
          { label: "test", budgetMs: 1000 },
          async () => await create.handler(input(bookLinkedTo(czechAct))),
        );
        deepStrictEqual(
          v.parse(
            v.object({
              code: v.number(),
              response: v.object({ code: v.string() }),
            }),
            unchecked,
          ),
          { code: 503, response: { code: "upstream_unavailable" } },
        );
        deepStrictEqual(await read(), before);

        const book = bookLinkedTo(euAct);
        const fault = store.failNext({
          method: "PUT",
          status: 403,
          code: "AccessDenied",
        });
        await verify({
          read,
          before,
          refused: input(book),
          refusal: {
            code: 503,
            response: {
              code: "FILE_USAGE_STORAGE_UNAVAILABLE",
              message: "Organization file usage is unavailable",
            },
            fault,
          },
          retry: input(book),
          seededIds: [editionId, siblingId, workId],
          createdResponse: {
            idKey: "edition",
            expected: (id) => ({
              edition: {
                id,
                organizationId,
                workId,
                editionLabel,
                publicationYear: null,
                publisher: null,
                publicationPlace: null,
                isbn: null,
                primaryActEliOverride: null,
                editorialCutoffDate: lawAsOf,
                scanState: "scanned",
                sourceSha256Hex: sha256Hex(book),
                sourceMime: MARKDOWN_MIME_TYPE,
                sourceFilename: filename,
                sourceByteSize: book.byteLength,
                createdBy: userId,
                updatedBy: userId,
              },
              revision: {
                organizationId,
                editionId: id,
                revisionNumber: 1,
                processorVersion: 1,
                extractorVersion: null,
                parseStatus: "ready",
                citationStatus: "pending",
                completenessManifest: null,
                toc: [],
                errorCode: null,
                errorMessage: null,
              },
              job: {
                organizationId,
                editionId: id,
                stage: "parse",
                status: "completed",
                attemptCount: 0,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
              },
              statedLinks: {
                type: "stored",
                stated: 1,
                found: 0,
                notChecked: 1,
                notFound: 0,
              },
            }),
            // The rows are answered as they were inserted.
            readStoredRows: async (id) => {
              const [stored] = await testDb
                .select({
                  sourceObjectKey: libraryEditions.sourceObjectKey,
                  editionCreatedAt: libraryEditions.createdAt,
                  revisionId: libraryRevisions.id,
                  revisionCreatedAt: libraryRevisions.createdAt,
                  jobId: libraryIngestionJobs.id,
                  jobCreatedAt: libraryIngestionJobs.createdAt,
                })
                .from(libraryEditions)
                .innerJoin(
                  libraryRevisions,
                  eq(libraryRevisions.editionId, libraryEditions.id),
                )
                .innerJoin(
                  libraryIngestionJobs,
                  eq(libraryIngestionJobs.revisionId, libraryRevisions.id),
                )
                .where(eq(libraryEditions.id, toSafeId<"libraryEdition">(id)));
              const { revisionId, jobId, sourceObjectKey, ...at } =
                stored ?? panic("The edition was not stored");
              return {
                edition: {
                  activeRevisionId: revisionId,
                  sourceObjectKey,
                  createdAt: at.editionCreatedAt,
                  updatedAt: at.editionCreatedAt,
                },
                revision: {
                  id: revisionId,
                  createdAt: at.revisionCreatedAt,
                  updatedAt: at.revisionCreatedAt,
                },
                job: {
                  id: jobId,
                  revisionId,
                  createdAt: at.jobCreatedAt,
                  updatedAt: at.jobCreatedAt,
                },
              };
            },
          },
          created: (id) => ({
            editions: new Set([
              ...before.editions,
              {
                id,
                label: editionLabel,
                lawAsOf,
                publishedRevision: 1,
                source: sha256Hex(book),
              },
            ]),
            revisions: [
              { editionId: id, parseStatus: "ready", citationStatus: "ready" },
            ],
            jobs: [{ editionId: id, status: "completed" }],
            sections: [
              {
                editionId: id,
                title: "Louky",
                text: "Louky\n\nTráva roste podle nařízení.",
              },
            ],
            links: [
              {
                editionId: id,
                text: "nařízení",
                address: euAct,
                reason: "not_checked",
              },
            ],
            objects: before.objects + 1,
            events: new Map([
              ["create", [{ userId, action: "create", resourceId: id }]],
              [
                "update",
                // Recorded with its files, parsed, read for citations and published.
                Array.from({ length: 4 }, () => ({
                  userId,
                  action: "update",
                  resourceId: id,
                })),
              ],
            ]),
          }),
        });
      },
    );
  },
);
