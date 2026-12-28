import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "content-delivery-intent",
  capability: "Recording stored-content delivery intent",
  owner: ["apps/api/src/lib/files/content-delivery.ts"],
  summary:
    "The handler invocation owns the delivery scope; response and audit " +
    "owners record their corresponding events through named entry points.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/files/content-delivery"],
    names: ["markContentDeliveryIntent"],
    allowed: [
      {
        path: "apps/api/src/handlers/contacts/selection/export.ts",
        reason:
          "Records delivery of generated CSV embedded in a structured capability response.",
      },
      {
        path: "apps/api/src/handlers/entities/pdf-signing-preview.ts",
        reason:
          "Records delivery of the stored first-page picture embedded in a JSON response for the signer.",
      },
      {
        path: "apps/api/src/handlers/files/redeem-delivery.ts",
        reason:
          "Records intent when an issued file grant redirects to object storage.",
      },
      {
        path: "apps/api/src/handlers/organization-settings/letterhead/content/get.ts",
        reason:
          "Records delivery of the normalized DOCX embedded in a JSON response for browser document creation.",
      },
      {
        path: "apps/api/src/lib/api-handlers.ts",
        reason:
          "Records intent for file bodies and disposition headers at the response boundary.",
      },
      {
        path: "apps/api/src/lib/secure-document-response.ts",
        reason: "Records intent when constructing a stored-content response.",
      },
      {
        path: "apps/api/src/lib/s3-presign.ts",
        reason: "Records intent when granting a stored-content URL.",
      },
      {
        path: "apps/api/src/lib/files/read-file.ts",
        reason:
          "Records intent before returning stored content through the internal file-read boundary.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
