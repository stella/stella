import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { libraryImportUploadKey } from "@/api/lib/library/source-upload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

/** A stored work with two editions, and one DOCX waiting in its upload slot. */
const openLibraryImportUpload = async (
  actors: Parameters<typeof seedLibraryEditions>[0],
  lines: readonly string[],
) => {
  const { organizationId } = actors;
  const seeded = await seedLibraryEditions(actors);
  const name = `${seeded.title}.docx`;
  const uploadId = createSafeId<"libraryImportUpload">();
  const uploadKey = libraryImportUploadKey({ organizationId, uploadId });
  const bytes = new Uint8Array(
    await minimalDocx(
      lines.map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join(""),
    ),
  );
  const store = startFakeS3();
  store.put(envBase.S3_BUCKET, uploadKey, bytes, DOCX_MIME_TYPE);
  return {
    ...seeded,
    store,
    uploadKey,
    file: { bytes, name, sha256Hex: sha256Hex(bytes) },
    upload: (id = uploadId) => ({
      uploadId: id,
      fileName: name,
      mimeType: DOCX_MIME_TYPE,
    }),
  };
};

export type LibraryImportUpload = Awaited<
  ReturnType<typeof openLibraryImportUpload>
>;

export const withLibraryImportUpload = async (
  actors: Parameters<typeof seedLibraryEditions>[0],
  lines: readonly string[],
  run: (fixture: LibraryImportUpload) => Promise<void>,
) => {
  const fixture = await openLibraryImportUpload(actors, lines);
  try {
    await run(fixture);
  } finally {
    fixture.store.stop();
  }
};
