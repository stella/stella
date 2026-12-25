export type DocumentWindowBudget = {
  /** UTF-8 bytes the head's blocks and text may serialize to, together. */
  headBytes: number;
  /** UTF-8 bytes the later headings may serialize to, together. */
  outlineBytes: number;
};

/**
 * The window a page rendered on a server reads. Measured on the web
 * server's render path, one render holds about a hundred times the JSON
 * bytes of the document it renders (the parsed read, the dehydrated query
 * state, the markup), so this keeps one render to tens of megabytes however
 * long the document is.
 */
export const SERVER_RENDER_DOCUMENT_WINDOW = {
  headBytes: 224 * 1024,
  outlineBytes: 64 * 1024,
} as const satisfies DocumentWindowBudget;
