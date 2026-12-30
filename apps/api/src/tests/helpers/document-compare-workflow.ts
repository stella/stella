import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  extractDocxText,
  FolioDocxReviewer,
  paragraph,
} from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import { entities, entityVersions, fields, properties } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import type { startFakeS3 } from "@/api/tests/helpers/fake-s3";

export const ORIGINAL_TERM = "The term is ten days.";
export const REVISED_TERM = "The term is thirty days.";

const agreement = async (term: string) => {
  const document = createEmptyDocument();
  document.package.document.content = [paragraph(term)];
  return new Uint8Array(await createDocx(document));
};

type SeedComparedDocumentOptions = {
  scopedDb: ScopedDb;
  store: Pick<ReturnType<typeof startFakeS3>, "put">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** The .docx for one version's term; a one-paragraph agreement by default. */
  fileFor?: (term: string) => Promise<Uint8Array>;
};

/** An original, a saved comparison after it, and a revision after both. */
export const seedComparedDocument = async ({
  scopedDb,
  store,
  organizationId,
  workspaceId,
  fileFor = agreement,
}: SeedComparedDocumentOptions) => {
  const documentId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const original = createSafeId<"entityVersion">();
  const comparison = createSafeId<"entityVersion">();
  const revision = createSafeId<"entityVersion">();
  const versions = [
    { id: original, term: ORIGINAL_TERM, source: null },
    {
      id: comparison,
      term: "A saved comparison.",
      source: {
        kind: "comparison" as const,
        baseVersionId: original,
        targetVersionId: original,
        mode: "strict" as const,
        granularity: "word" as const,
        baseTrackedChanges: "keep" as const,
        targetTrackedChanges: "keep" as const,
      },
    },
    { id: revision, term: REVISED_TERM, source: null },
  ];
  const files = await Promise.all(
    versions.map(async (version) => ({
      ...version,
      fileId: createSafeId<"userFile">(),
      bytes: await fileFor(version.term),
    })),
  );
  for (const { bytes, fileId } of files) {
    store.put(
      envBase.S3_BUCKET,
      createFileKey({
        organizationId,
        workspaceId,
        fileId,
        mimeType: DOCX_MIME_TYPE,
      }),
      bytes,
      DOCX_MIME_TYPE,
    );
  }
  await scopedDb(async (tx) => {
    await tx.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: "Agreement",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
      status: "fresh",
    });
    await tx.insert(entities).values({
      id: documentId,
      workspaceId,
      kind: "document",
      name: "Agreement",
    });
    await tx.insert(entityVersions).values(
      files.map(({ id, source }, index) => ({
        id,
        entityId: documentId,
        workspaceId,
        versionNumber: index + 1,
        source,
      })),
    );
    await tx
      .update(entities)
      .set({ currentVersionId: revision })
      .where(eq(entities.id, documentId));
    await tx.insert(fields).values(
      files.map(({ id, fileId, bytes }) => ({
        id: createSafeId<"field">(),
        workspaceId,
        propertyId,
        entityVersionId: id,
        content: {
          version: 1 as const,
          type: "file" as const,
          id: fileId,
          fileName: "Agreement.docx",
          mimeType: DOCX_MIME_TYPE,
          sizeBytes: bytes.byteLength,
          encrypted: false,
          sha256Hex: sha256Hex(bytes),
          pdfFileId: null,
        },
      })),
    );
  });
  return { documentId, propertyId, original, revision };
};

/** What a redline says with its changes rejected and with them accepted. */
export const readRedline = async (bytes: Uint8Array) => {
  const text = async (decide: (reviewer: FolioDocxReviewer) => void) => {
    const reviewer = await FolioDocxReviewer.fromBuffer(
      Uint8Array.from(bytes).buffer,
    );
    decide(reviewer);
    const { paragraphs } = await extractDocxText(
      new Uint8Array(await reviewer.toBuffer()),
    );
    return paragraphs.map((item) => item.text).filter(Boolean);
  };
  return {
    rejected: await text((reviewer) => {
      reviewer.rejectAll();
    }),
    accepted: await text((reviewer) => {
      reviewer.acceptAll();
    }),
  };
};
