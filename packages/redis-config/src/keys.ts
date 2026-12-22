/**
 * Cluster-legal construction of every non-queue Valkey key, and the registry
 * of the identities that use each key family.
 *
 * Valkey runs as a single node today, but the code stays cluster-legal so the
 * migration is a connection-module change (see `/conventions-scale`). Three
 * properties this module owns:
 *
 * 1. Every key carries a `{hashtag}` slot. A cluster routes by the hashtag
 *    alone, so keys that a multi-key command or Lua script touches together
 *    must name the same slot; keys that are only ever read one at a time
 *    should name their own natural unit so the keyspace spreads across the
 *    ring instead of piling onto one node.
 * 2. Every key has a declared expiry. Valkey holds only ephemeral
 *    coordination, so an unbounded key is a decision, recorded in
 *    `COORDINATION_SCOPES` with its reason, not an oversight.
 * 3. Every key family names the Valkey identities that touch it; the ACL
 *    manifest grants each identity exactly those patterns, so a key cannot be
 *    added without deciding who may use it.
 *
 * BullMQ keys are deliberately out of scope: BullMQ owns its own layout under
 * its prefix, and that prefix flips only at the cluster migration behind a
 * queue drain (see `apps/api/src/lib/redis-client.ts`). The API declares the
 * identities of each queue beside its queue table
 * (`apps/api/src/bullmq-queue-identities.ts`).
 */

import { panic } from "better-result";
import * as v from "valibot";

import type { ValkeyAclGrant, ValkeyIdentity } from "./valkey-identity";

/**
 * Prefix of the collaboration server's keys and channels. Hocuspocus builds
 * its room channels and locks under it (`collab:{<room id>}`,
 * `collab:{<room id>}:lock`), so they follow this module's layout.
 */
export const FOLIO_COLLAB_REDIS_SCOPE = "collab";

type CoordinationScopeEntry = {
  /**
   * How a scope's keys stop existing. `ttl` means every write sets one, so a
   * flush or a missed cleanup cannot leak the key forever. `unbounded` means
   * the key outlives its writes on purpose and must say why.
   */
  readonly expiry: "ttl" | "unbounded";
  readonly identities: readonly ValkeyIdentity[];
};

/** Keys `<scope>:{<slot>}[:<suffix>]`, built by `coordinationKey`. */
export const COORDINATION_SCOPES = {
  "link-icons": { expiry: "ttl", identities: ["api"] },
  "api-ratelimit": { expiry: "ttl", identities: ["api"] },
  "case-law-publisher-gate": { expiry: "ttl", identities: ["api"] },
  "auth-ratelimit": { expiry: "ttl", identities: ["api"] },
  "mcp-gateway-ratelimit": { expiry: "ttl", identities: ["api"] },
  "action-admission": { expiry: "ttl", identities: ["api"] },
  "mcp-read-fence": { expiry: "ttl", identities: ["api"] },
  "feedback-intake": { expiry: "ttl", identities: ["api"] },
  "sign-in-code-delivery": { expiry: "ttl", identities: ["api"] },
  // A sealed file delivery grant, under the hash of its link's token; the
  // TTL is the link's own expiry.
  "file-delivery-grant": { expiry: "ttl", identities: ["api"] },
  // Pub/sub channels do not materialize values. The only stored key Hocuspocus
  // keeps under this scope is its Redlock key, whose lockTimeout supplies its
  // TTL.
  [FOLIO_COLLAB_REDIS_SCOPE]: { expiry: "ttl", identities: ["collaboration"] },
  "access-observation": { expiry: "ttl", identities: ["api"] },
  "security-canary": { expiry: "ttl", identities: ["api"] },
  // Written by the document-processing worker; the API reads it to report
  // whether OCR is available.
  "ocr-readiness": {
    expiry: "ttl",
    identities: ["api", "document-processing"],
  },
  "workflow-run": { expiry: "ttl", identities: ["api"] },
  // The OCR repair sweep's resume cursor. A TTL would silently restart the
  // sweep from the beginning of the field table whenever the sweep paused for
  // longer than the window; the key is a single compare-and-set slot, is
  // rewritten on every sweep tick, and losing it costs one redundant pass
  // rather than any correctness. The sweep runs in the document-processing
  // worker's reconciliation; the API loads the same module for its
  // scheduled document-processing tasks.
  "ocr-repair-cursor": {
    expiry: "unbounded",
    identities: ["api", "document-processing"],
  },
} as const satisfies Record<string, CoordinationScopeEntry>;

export type CoordinationScope = keyof typeof COORDINATION_SCOPES;

const coordinationKeySchema = v.pipe(v.string(), v.brand("CoordinationKey"));

/**
 * A Valkey key built by this module. Command helpers accept only this type, so
 * a hand-assembled string cannot reach a key position.
 */
export type CoordinationKey = v.InferOutput<typeof coordinationKeySchema>;

// Hashtag delimiters are structural: a slot containing one would silently move
// the key to a different slot than the caller named. Percent-escape them (and
// the escape character itself) so distinct inputs stay distinct.
const HASHTAG_DELIMITERS = /[%{}]/u;
const escapeSlot = (slot: string): string =>
  HASHTAG_DELIMITERS.test(slot)
    ? slot.replaceAll("%", "%25").replaceAll("{", "%7B").replaceAll("}", "%7D")
    : slot;

type CoordinationKeyOptions = {
  /** Namespace owning the key; also the ownership boundary for reviews. */
  scope: CoordinationScope;
  /**
   * Colocation unit, emitted as the `{hashtag}`. Keys sharing a slot land on
   * one cluster node and may be touched by one multi-key command or script.
   */
  slot: string;
  /** Optional discriminator between keys within one slot. */
  suffix?: string | undefined;
};

const buildKey = ({ scope, slot, suffix }: CoordinationKeyOptions) => {
  if (slot.length === 0) {
    panic(`Coordination key for scope "${scope}" was built with an empty slot`);
  }
  const base = `${scope}:{${escapeSlot(slot)}}`;
  return v.parse(
    coordinationKeySchema,
    suffix === undefined ? base : `${base}:${suffix}`,
  );
};

/** Build a key in a scope whose every write carries a TTL. */
export const coordinationKey = (
  options: CoordinationKeyOptions,
): CoordinationKey => {
  if (COORDINATION_SCOPES[options.scope].expiry === "unbounded") {
    panic(
      `Coordination scope "${options.scope}" is unbounded; use unboundedCoordinationKey`,
    );
  }
  return buildKey(options);
};

/**
 * Build a key in a scope declared `unbounded` above. Separate from
 * `coordinationKey` so an expiry-free key is explicit at its call site rather
 * than an omission the reader has to notice.
 */
export const unboundedCoordinationKey = (
  options: CoordinationKeyOptions,
): CoordinationKey => {
  if (COORDINATION_SCOPES[options.scope].expiry !== "unbounded") {
    panic(
      `Coordination scope "${options.scope}" requires a TTL; use coordinationKey`,
    );
  }
  return buildKey(options);
};

const PUBLISHER_GATE_PREFIX = "case-law:publisher-gate";
const COLLAB_AUTHORITY_PREFIX = `${FOLIO_COLLAB_REDIS_SCOPE}:authority`;

type FixedLayoutKeyFamily = {
  /** ACL globs covering every key the family's builder returns. */
  readonly patterns: readonly string[];
  readonly identities: readonly ValkeyIdentity[];
};

/**
 * Key families whose layout predates `coordinationKey` and is kept, because
 * processes that cannot switch layouts at the same moment contend on the same
 * keys. The builder below each layout is the only place it is spelled, and
 * every write to these keys carries a TTL.
 */
export const FIXED_LAYOUT_KEY_FAMILIES = {
  // Rolling workers share publisher pacing on these keys, and the plane
  // worker paces the same publishers through the gate it vendors.
  "case-law-publisher-pacing": {
    patterns: [`${PUBLISHER_GATE_PREFIX}:*`, `{${PUBLISHER_GATE_PREFIX}:*}:*`],
    identities: ["api", "plane-worker"],
  },
  // During a rolling deploy, instances of two releases contend for one room's
  // lease; under two layouts both would serve and write the room's journal.
  "collab-room-authority": {
    patterns: [`${COLLAB_AUTHORITY_PREFIX}:*`],
    identities: ["collaboration"],
  },
} as const satisfies Record<string, FixedLayoutKeyFamily>;

type PublisherGateKeys = {
  key: CoordinationKey;
  cooldownKey: CoordinationKey;
  dispatchKey: CoordinationKey;
  paceKey: CoordinationKey;
  connectionKey: CoordinationKey;
};

/**
 * A publisher gate's pacing key and the cooldown, dispatch, adaptive pace and
 * connection lease keys its scripts touch with it. Valkey hashes an unbraced key in full;
 * bracing that full key colocates the others with it.
 */
export const publisherGateKeys = (slot: string): PublisherGateKeys => {
  if (slot.length === 0 || /[{}]/u.test(slot)) {
    panic(`Publisher gate slot "${slot}" must be non-empty and unbraced`);
  }
  const key = `${PUBLISHER_GATE_PREFIX}:${slot}`;
  return {
    key: v.parse(coordinationKeySchema, key),
    cooldownKey: v.parse(coordinationKeySchema, `{${key}}:cooldown`),
    dispatchKey: v.parse(coordinationKeySchema, `{${key}}:dispatch`),
    paceKey: v.parse(coordinationKeySchema, `{${key}}:pace`),
    connectionKey: v.parse(coordinationKeySchema, `{${key}}:connection`),
  };
};

/**
 * A collaboration room's authority lease. The room name is Hocuspocus's
 * document name, `{<room id>}`, so the lease shares the room's slot.
 */
export const collabRoomAuthorityLeaseKey = (
  roomName: string,
): CoordinationKey => {
  if (roomName.length === 0) {
    panic("Collaboration room authority lease was built with an empty room");
  }
  return v.parse(
    coordinationKeySchema,
    `${COLLAB_AUTHORITY_PREFIX}:${roomName}`,
  );
};

/** The ACL key globs every key family above needs, from its layout. */
export const keyAclGrants = (): ValkeyAclGrant[] => [
  ...Object.entries(COORDINATION_SCOPES).map(
    ([scope, { identities }]): ValkeyAclGrant => ({
      entry: `key-scope:${scope}`,
      pattern: `${scope}:*`,
      identities,
    }),
  ),
  ...Object.entries(FIXED_LAYOUT_KEY_FAMILIES).flatMap(
    ([family, { patterns, identities }]) =>
      patterns.map((pattern): ValkeyAclGrant => ({
        entry: `key-family:${family}`,
        pattern,
        identities,
      })),
  ),
];

/**
 * A relative lifetime, or `epoch-milliseconds`: an absolute expiry on the
 * server clock, so a key can end exactly when another one does.
 */
type CoordinationTtl = {
  unit: "seconds" | "milliseconds" | "epoch-milliseconds";
  value: number;
};

const TTL_TOKEN = {
  seconds: "EX",
  milliseconds: "PX",
  "epoch-milliseconds": "PXAT",
} as const satisfies Record<CoordinationTtl["unit"], string>;

const ttlArguments = ({ unit, value }: CoordinationTtl): [string, string] => [
  TTL_TOKEN[unit],
  String(value),
];

type CoordinationSetOptions = {
  key: CoordinationKey;
  value: string;
  ttl: CoordinationTtl;
  /** `NX`: only set when the key does not already exist (lock acquisition). */
  onlyIfAbsent?: boolean;
};

/**
 * `SET` arguments for a coordination key. `ttl` is required: a coordination
 * value that outlives its window is a fact living only in Valkey.
 */
export const coordinationSetArguments = ({
  key,
  value,
  ttl,
  onlyIfAbsent = false,
}: CoordinationSetOptions): [key: CoordinationKey, ...rest: string[]] =>
  onlyIfAbsent
    ? [key, value, ...ttlArguments(ttl), "NX"]
    : [key, value, ...ttlArguments(ttl)];

/** `EXPIRE` arguments; renews a lease without rewriting its value. */
export const coordinationExpireArguments = (
  key: CoordinationKey,
  ttlSeconds: number,
): [key: CoordinationKey, ttlSeconds: string] => [key, String(ttlSeconds)];
