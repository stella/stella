/**
 * The Valkey users processes connect as, each with the processes that run
 * under it. The key and channel registries (`keys.ts`, `channels.ts`) name the
 * identities that use each entry, and `valkey-acl.gen.json` grants each
 * identity exactly those patterns.
 */
export const VALKEY_IDENTITIES = {
  api: "The API server, the workers it hosts in its task (file derivatives among them) and the case-law replay task.",
  collaboration: "The collaboration server (apps/collab).",
  "document-processing":
    "The document-processing worker, in its durable service and its OCR task.",
  // The plane worker deploys from its own repository; the SK ÚS raw
  // completion task is the one entrypoint here that runs under it.
  "plane-worker":
    "The case-law plane worker and the SK ÚS raw completion task. The worker vendors apps/api/src/lib/rate-limit/publisher-request-gate.ts and the task loads it, so their publisher fetches share pacing with the API's; neither uses any other key or channel declared here.",
} as const satisfies Record<string, string>;

export type ValkeyIdentity = keyof typeof VALKEY_IDENTITIES;

type ValkeyRegistryKind = "key-scope" | "key-family" | "queue" | "channel";

/**
 * A registry entry, `<kind>:<id>`: a coordination scope, a fixed-layout key
 * family, a BullMQ queue or a channel.
 */
export type ValkeyRegistryEntry = `${ValkeyRegistryKind}:${string}`;

/** An ACL glob (key or channel), the entry it serves and its identities. */
export type ValkeyAclGrant = {
  entry: ValkeyRegistryEntry;
  pattern: string;
  identities: readonly ValkeyIdentity[];
};
