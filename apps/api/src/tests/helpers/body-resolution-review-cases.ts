export const BODY_RESOLUTION_REVIEW_CASES = [
  {
    key: "section collection with a missing snapshot",
    host: "body",
    collection: "partial",
    collectionSnapshot: "missing",
  },
  {
    key: "section collection with a corrupt snapshot",
    host: "body",
    collection: "partial",
    collectionSnapshot: "corrupt",
  },
  {
    key: "headnote with stored plaintext",
    host: "top",
    plaintext: "present",
    singleHeadnote: true,
    noDocumentUrl: true,
  },
  {
    key: "headnote with stored plaintext and publisher fields",
    host: "top",
    plaintext: "present",
    singleHeadnote: true,
    metadataHeadnotes: true,
    noDocumentUrl: true,
  },
  {
    key: "redistribution revoked during deferred fetch",
    deferred: true,
    withdrawal: "during-fetch",
  },
  {
    key: "redistribution withdrawn before preparation",
    withdrawal: "before-read",
  },
] as const;

/** The decision's own number, as metadata states it and the court prints it. */
export const PRINTED_CASE_NUMBER = "1 Cdo 1/2026";

// The full MCP read includes text. Ask for the publisher fields as well.
export const BODY_RESOLUTION_MCP_FIELDS = ["metadata", "textFields"] as const;
