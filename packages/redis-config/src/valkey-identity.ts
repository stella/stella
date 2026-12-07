/**
 * The Valkey users stella's processes connect as. Every deployed process runs
 * under exactly one of them:
 *
 * - `api`: the API server, the workers it hosts in its task (file
 *   derivatives among them) and the case-law replay task;
 * - `document-processing`: the document-processing worker;
 * - `collaboration`: the collaboration server (`apps/collab`).
 *
 * The key and channel registries (`keys.ts`, `channels.ts`) name the
 * identities that use each entry, and `valkey-acl.gen.json` grants each
 * identity exactly those patterns.
 */
export type ValkeyIdentity = "api" | "collaboration" | "document-processing";

/** An ACL glob (key or channel) and the identities it is granted to. */
export type ValkeyAclGrant = {
  pattern: string;
  identities: readonly ValkeyIdentity[];
};
