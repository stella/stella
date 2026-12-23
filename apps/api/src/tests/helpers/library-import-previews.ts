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
        editorialCutoffDate: null,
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
      lawAsOf: { type: "not_stated" },
      commentsOn: { type: "not_stated" },
      // A DOCX has neither front matter nor stated links.
      frontMatterProblems: [],
      statedLinks: null,
      volumeLabel: null,
      partLabel: { value: title, source: "filename", confidence: "low" },
      sequenceNumber: null,
    },
  ],
});

/** Every library row and event the organization has, not only the seeded ones. */
const readOrganizationLibrary = async (
  scope: ReturnType<typeof executeRowsScopedDb>,
) =>
  await scope(async (tx) => ({
    works: await tx
      .select({ id: libraryWorks.id, title: libraryWorks.title })
      .from(libraryWorks)
      .orderBy(libraryWorks.id),
    editions: await tx
      .select({ id: libraryEditions.id, label: libraryEditions.editionLabel })
      .from(libraryEditions)
      .orderBy(libraryEditions.id),
    revisions: await tx
      .select({ id: libraryRevisions.id })
      .from(libraryRevisions)
      .orderBy(libraryRevisions.id),
    events: await tx
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .orderBy(auditLogs.id),
  }));

const previewFixture = async ({
  scope,
  uploaded,
}: {
  scope: ReturnType<typeof executeRowsScopedDb>;
  uploaded: LibraryImportUpload;
}) => {
  const readLibrary = async () => ({
    ...(await readOrganizationLibrary(scope)),
    objects: uploaded.store.objects.size,
  });
  return {
    preview: expectedPreview(uploaded),
    /** The library as it was seeded, which no preview changes. */
    library: await readLibrary(),
    readLibrary,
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
  Awaited<ReturnType<typeof previewFixture>> & {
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
          ...(await previewFixture({ scope, uploaded })),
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
