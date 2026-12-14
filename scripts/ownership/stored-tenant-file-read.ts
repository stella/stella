import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "stored-tenant-file-read",
  capability: "Reading tenant-scoped stored file bytes",
  owner: ["apps/api/src/lib/file-scan/stored-file.ts"],
  summary:
    "`readTenantStoredFile` owns stored file reads confined to one workspace. Named " +
    "processing, maintenance, and transport-test consumers use the raw " +
    "readers for their specific operations.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/s3-presign"],
    names: ["openTenantS3ObjectStream", "readTenantS3ArrayBuffer"],
    allowed: [
      {
        path: "apps/api/src/lib/file-delivery/owned-source.ts",
        reason:
          "Reads a caller's scoped delivery for integrity verification before the matter upload scan.",
      },
      {
        path: "apps/api/src/lib/agent-skills/skill-export.ts",
        reason:
          "Loads a skill file's stored original for the package export; the bytes are checked against the recorded digest and archived, never parsed.",
      },
      {
        path: "apps/api/src/handlers/contacts/extract-procuracao.ts",
        reason: "Loads an authorized document for contact extraction.",
      },
      {
        path: "apps/api/src/handlers/seller-profiles/logo/update.ts",
        reason:
          "Loads a presigned issuer-logo upload from its staging key for the upload scan; a staging key is never a stored file key.",
      },
      {
        path: "apps/api/src/lib/library/source-upload.ts",
        reason:
          "Loads a presigned library import upload from its staging key for the upload scan; a staging key is never a stored file key.",
      },
      {
        path: "apps/api/src/lib/billing/seller-logo/storage.ts",
        reason:
          "Loads an issuer's stored logo, already scanned and checked when it was stored, for the invoice renderer to embed; the bytes reach no other parser.",
      },
      {
        path: "apps/api/src/lib/document-processing-queue.ts",
        reason: "Loads tenant-scoped source bytes for document processing.",
      },
      {
        path: "apps/api/src/lib/ocr-local/recognize-local.ts",
        reason: "Loads tenant-scoped source bytes for local recognition.",
      },
      {
        path: "apps/api/src/lib/files/mailbox-stream-text.ts",
        reason: "Streams a tenant-scoped mailbox too large to hold whole.",
      },
      {
        path: "apps/api/src/lib/files/reserved-object-evidence.ts",
        reason:
          "Compares a stored object with its unsettled write reservation; the bytes reach no parser.",
      },
      {
        path: "apps/api/src/lib/s3-presign.test.ts",
        reason: "Exercises tenant-scoped object reads.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
