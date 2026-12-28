// parser-output-unchanged: [it-constitutional] It reads its own entry of the address table, never the Austrian one.
export const AT_RIS_METADATA_URL_SCHEMA = {
  decisionTextDocument: "url",
  documentParts: { items: { formats: { items: { url: "url" } } } },
} as const;

export const AT_RIS_HEADNOTE_METADATA_URL_SCHEMA = {
  ...AT_RIS_METADATA_URL_SCHEMA,
  headnotes: { items: { documentUrl: "url" } },
  embeddedFiles: { files: { items: { url: "url" } } },
} as const;
