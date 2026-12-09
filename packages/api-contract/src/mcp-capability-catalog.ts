/**
 * The caller's capability catalog as one read. The server serves every
 * capability the caller may describe as one canonical JSON text, and
 * advertises the sha256 of that text on `tools/list`. A command-line client
 * builds its capability commands from the text and sends the digest with
 * every capability call; the server refuses a call whose digest is not the
 * caller's current one, so a command cannot run against a schema it was not
 * built from.
 */
export const MCP_CAPABILITY_CATALOG = {
  /** Read with `resources/read`; not listed in `resources/list`. */
  resourceUri: "stella://capabilities/catalog",
  /** Request header carrying the digest a capability call was built from. */
  digestHeader: "x-stella-capability-catalog",
  /** `tools/list` result `_meta` key carrying `{ digest }`. */
  toolsListMetaKey: "capabilityCatalog",
} as const;
