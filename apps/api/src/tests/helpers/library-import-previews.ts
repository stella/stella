import { eq } from "drizzle-orm";

import {
  auditLogs,
  libraryEditions,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { NO_AUDIT } from "@/api/tests/helpers/handler-context";
import {
  type LibraryImportUpload,
  withLibraryImportUpload,
} from "@/api/tests/helpers/library-import-uploads";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import type { getRlsFixture } from "@/api/tests/security/rls-fixture";

type RlsFixture = Awaited<ReturnType<typeof getRlsFixture>>;

const EDITION = "3. vydání";
const YEAR = 2031;

/** What the import dialog proposes for the uploaded book. */
const expectedPreview = ({
  file: { bytes, name, sha256Hex },
  title,
  workId,
}: LibraryImportUpload) => ({
  plan: {
    recommendedMode: "one_book",
    totalFiles: 1,
    groups: [
      {
        groupId: "group-1",
        suggestedTitle: title,
        titleSource: "filename",
        authors: [],
        editionLabel: EDITION,
        publicationYear: YEAR,
        publisher: null,
        isbn: null,
        language: null,
        jurisdiction: null,
        primaryActEli: null,
        // The stored work is the one the file's name matches.
        suggestedTarget: {
          kind: "new_edition",
          workId,
          workTitle: title,
          reason: `Matched existing work "${title}"`,
          confidence: "medium",
        },
        parts: [
          {
            fileIndex: 0,
            filename: name,
            logicalPartId: "part-001",
            ordinal: 0,
            partLabel: title,
            volumeLabel: null,
            sequenceNumber: null,
            warnings: [],
          },
        ],
        warnings: [],
      },
    ],
  },
  files: [
    {
      filename: name,
      format: "docx",
      sha256Hex,
      byteSize: bytes.byteLength,
      commonStem: title,
      title: { value: title, source: "filename", confidence: "low" },
      authors: null,
      editionLabel: {
        value: EDITION,
        source: "title_page",
        confidence: "medium",
      },
      publicationYear: {
        value: YEAR,
        source: "title_page",
        confidence: "medium",
      },
      publisher: null,
      isbn: null,
      language: null,
      jurisdiction: null,
      primaryActEli: null,
      volumeLabel: null,
      partLabel: { value: title, source: "filename", confidence: "low" },
      sequenceNumber: null,
    },
  ],
});

const previewFixture = ({
  scope,
  uploaded,
}: {
  scope: ReturnType<typeof executeRowsScopedDb>;
  uploaded: LibraryImportUpload;
}) => {
  const { editionId, siblingId, store, title, workId } = uploaded;
  return {
    preview: expectedPreview(uploaded),
    /** The library as it was seeded, which no preview changes. */
    library: {
      works: [{ id: workId, title }],
      editions: new Set([
        { id: editionId, label: "1" },
        { id: siblingId, label: "2" },
      ]),
      revisions: [],
      events: [],
      objects: 1,
    },
    readLibrary: async () => ({
      ...(await scope(async (tx) => ({
        works: await tx
          .select({ id: libraryWorks.id, title: libraryWorks.title })
          .from(libraryWorks)
          .where(eq(libraryWorks.title, title)),
        editions: new Set(
          await tx
            .select({
              id: libraryEditions.id,
              label: libraryEditions.editionLabel,
            })
            .from(libraryEditions)
            .where(eq(libraryEditions.workId, workId)),
        ),
        revisions: await tx
          .select({ id: libraryRevisions.id })
          .from(libraryRevisions)
          .where(eq(libraryRevisions.editionId, editionId)),
        events: await tx
          .select({ id: auditLogs.id })
          .from(auditLogs)
          .where(eq(auditLogs.resourceId, editionId)),
      }))),
      objects: store.objects.size,
    }),
  };
};

const previewContext =
  ({ testDb, ids }: RlsFixture) =>
  (role: "intern" | "owner") => {
    const { orgA: organizationId, userA1: userId } = ids;
    return {
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      safeDb: executeRowsSafeDb(
        createSafeDb(testDb, [], organizationId, userId),
      ),
      scopedDb: executeRowsScopedDb(
        createScopedDb(testDb, [], organizationId, userId),
      ),
      audit: NO_AUDIT,
    };
  };

type LibraryImportPreview = LibraryImportUpload &
  ReturnType<typeof previewFixture> & {
    context: ReturnType<typeof previewContext>;
  };

/** A library one of whose works an uploaded book is a new edition of. */
export const withLibraryImportPreview = async (
  rls: RlsFixture,
  run: (fixture: LibraryImportPreview) => Promise<void>,
) => {
  const { testDb, ids } = rls;
  const { orgA: organizationId, userA1: actorUserId } = ids;
  const scope = executeRowsScopedDb(
    createScopedDb(testDb, [], organizationId, actorUserId),
  );
  await withLibraryImportUpload(
    { scope, organizationId, actorUserId },
    ["Louky a mraky", EDITION, `© ${String(YEAR)}`],
    async (uploaded) => {
      try {
        await run({
          ...uploaded,
          ...previewFixture({ scope, uploaded }),
          context: previewContext(rls),
        });
      } finally {
        await testDb
          .delete(libraryWorks)
          .where(eq(libraryWorks.id, uploaded.workId));
      }
    },
  );
};
