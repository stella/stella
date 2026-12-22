import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { createLibrarySourceKey } from "@/api/lib/file-key";
import type { LibraryActors } from "@/api/tests/helpers/library-actors";

export const seedLibraryEditions = async ({
  scope,
  organizationId,
  actorUserId,
}: Pick<LibraryActors, "actorUserId" | "organizationId" | "scope">) => {
  const workId = createSafeId<"libraryWork">();
  const editionId = createSafeId<"libraryEdition">();
  const siblingId = createSafeId<"libraryEdition">();
  const primaryActEli = "eli/cz/sb/2012/89";
  const title = "Občanský zákoník s výkladem";
  await scope(async (tx) => {
    await tx.insert(libraryWorks).values({
      id: workId,
      organizationId,
      createdBy: actorUserId,
      title,
      jurisdiction: "CZE",
      language: "cs",
      primaryActEli,
    });
    await tx.insert(libraryEditions).values(
      [editionId, siblingId].map((id, index) => ({
        id,
        workId,
        organizationId,
        createdBy: actorUserId,
        editionLabel: String(index + 1),
        sourceObjectKey: createLibrarySourceKey({
          organizationId,
          editionId: id,
          sanitizedFileName: "commentary.docx",
        }),
        sourceSha256Hex: "a".repeat(64),
        sourceFilename: "commentary.docx",
        sourceByteSize: 1024,
        sourceMime: DOCX_MIME_TYPE,
      })),
    );
  });
  return { workId, editionId, siblingId, primaryActEli, title };
};
