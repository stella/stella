import * as v from "valibot";

import { MCP_ADVANCED_RESOURCE_SCOPES } from "@stll/api-contract";
import { maxOf } from "@stll/collections";
import { statements } from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";

import { API_KEY_RATE_LIMITS } from "@/api/lib/rate-limit/budget-config";
import type { McpMode } from "@/api/mcp/constants";

/**
 * `statements` widened to an index signature. This is an ordinary assignment
 * rather than a cast: it lets an arbitrary string key be looked up (yielding
 * `undefined` for unknown resources) without asserting anything the compiler
 * cannot already check.
 */
const STATEMENT_ACTIONS: Record<string, readonly string[]> = statements;

/** Resources `statements` no longer has, which stored keys may still name. */
const RETIRED_PERMISSION_RESOURCES: ReadonlySet<string> = new Set(["flow"]);

/** Shape ceilings for new requests; stored grants retain their existing parser. */
export const MACHINE_API_KEY_PERMISSION_REQUEST_LIMITS = {
  resources: Object.keys(STATEMENT_ACTIONS).length,
  actionsPerResource: maxOf([
    0,
    ...Object.values(STATEMENT_ACTIONS).map((actions) => actions.length),
  ]),
  actionNameChars: maxOf([
    0,
    ...Object.values(STATEMENT_ACTIONS).flatMap((actions) =>
      actions.map((action) => action.length),
    ),
  ]),
};

/**
 * Shared, dependency-light configuration for machine (CI/agent/CLI) API keys.
 *
 * This module deliberately imports neither `lib/auth.ts` nor the database: both
 * the auth plugin registration and the MCP credential path need these constants,
 * and routing them through a leaf module keeps that from becoming an import
 * cycle.
 */

/**
 * `configId` for the machine-key configuration registered on the API key plugin.
 * Every lifecycle call must pass it — the plugin scopes `get`/`update`/`delete`
 * by `configId`, so a key minted under this configuration cannot be manipulated
 * through a differently-configured endpoint.
 */
export const MACHINE_API_KEY_CONFIG_ID = "machine";

/**
 * Credential prefix. This is the discriminator the MCP transport uses to tell a
 * machine key from a JWT bearer token (a JWT is three base64url segments and can
 * never begin with this), and it is what makes leaked keys greppable in logs and
 * secret scanners.
 */
export const MACHINE_API_KEY_PREFIX = "stella_mk_";

/** Random bytes (pre-prefix) in a generated key. */
export const MACHINE_API_KEY_LENGTH = 64;

/**
 * Max length of the human-facing key name. One constant drives both the HTTP
 * boundary schema (`machineApiKeyNameSchema`) and the plugin's own
 * `maximumNameLength`, so the boundary cannot accept a name the plugin then
 * rejects with its own 400. The plugin defaults this to 32; we set both.
 */
export const MACHINE_API_KEY_NAME_MAX_LENGTH = 64;

/**
 * Characters of the key stored in plaintext so the UI/CLI can identify a key it
 * can never show again. Covers the prefix plus a short discriminating tail.
 */
export const MACHINE_API_KEY_START_LENGTH = MACHINE_API_KEY_PREFIX.length + 6;

/**
 * Per-key request budget. Machine callers are batchy by nature, so this is well
 * above the interactive auth limits (`AUTH_RATE_LIMITS.signIn` etc., which guard
 * brute-forcing a human secret) while still bounding a runaway or stolen key.
 * The window is milliseconds — the plugin's unit, not the seconds used by
 * better-auth's own rate limiter.
 */
export const MACHINE_API_KEY_RATE_LIMIT = API_KEY_RATE_LIMITS.machine;

/**
 * Lifetime bounds. A machine credential with no expiry is a credential nobody
 * ever rotates, so an expiry is always set and capped.
 *
 * The units are the plugin's, and they are not consistent — the suffixes here
 * are load-bearing, do not "tidy" them into one unit:
 *  - `keyExpiration.defaultExpiresIn` is **seconds**. The plugin's own type
 *    comment claims milliseconds, but the implementation feeds it to
 *    `getDate(value, "sec")` on the same line as the client-supplied value, so
 *    the comment is wrong and seconds is what actually applies.
 *  - `keyExpiration.minExpiresIn` / `maxExpiresIn` are **days**; the plugin
 *    divides the client's seconds by 86400 before comparing.
 *  - `createApiKey`'s `expiresIn` body field is **seconds**.
 */
export const MACHINE_API_KEY_EXPIRY = {
  defaultSeconds: 90 * 24 * 60 * 60,
  minDays: 1,
  maxDays: 365,
} as const;

/**
 * Scopes a machine key may carry. Anonymized-resource scopes are deliberately
 * excluded: they exist for a different consent surface and are not something an
 * org admin grants to a headless caller here.
 */
export const MACHINE_API_KEY_GRANTABLE_SCOPES = MCP_ADVANCED_RESOURCE_SCOPES;

export type MachineApiKeyScope =
  (typeof MACHINE_API_KEY_GRANTABLE_SCOPES)[number];

export const API_KEY_KIND = {
  machine: "machine",
  personal: "personal",
} as const;
export type ApiKeyKind = (typeof API_KEY_KIND)[keyof typeof API_KEY_KIND];

export const PERSONAL_API_KEY_SCOPES = [
  "stella:search",
  "stella:read",
  "stella:documents_write",
  "stella:matters_write",
  "stella:contacts_write",
  "stella:knowledge_write",
] as const satisfies readonly MachineApiKeyScope[];
export type PersonalApiKeyScope = (typeof PERSONAL_API_KEY_SCOPES)[number];
export const PERSONAL_API_KEY_AUDIENCES = [
  "default",
  "law",
] as const satisfies readonly McpMode[];
export const PERSONAL_API_KEY_DEFAULT_SCOPES = [
  "stella:search",
  "stella:read",
] as const;
export const PERSONAL_API_KEY_ACTIVE_LIMIT = 5;
export const PERSONAL_API_KEY_POLICIES = ["enabled", "disabled"] as const;

// Every kind decides its limits at the owning mint boundary.
export const API_KEY_POLICY = {
  machine: {
    defaultDays: MACHINE_API_KEY_EXPIRY.defaultSeconds / 86_400,
    minDays: MACHINE_API_KEY_EXPIRY.minDays,
    maxDays: MACHINE_API_KEY_EXPIRY.maxDays,
  },
  personal: { defaultDays: 30, minDays: 1, maxDays: 90 },
} as const satisfies Record<
  ApiKeyKind,
  { defaultDays: number; minDays: number; maxDays: number }
>;

const machineApiKeyScopeSchema = v.picklist(MACHINE_API_KEY_GRANTABLE_SCOPES);

/**
 * The audiences a machine key may be bound to: exactly those whose resource
 * scopes this configuration can grant. The anonymized audience is absent
 * because its `stella:*_anonymized` scopes are not grantable here, so a key
 * bound to it could never carry a scope that surface accepts.
 *
 * A literal tuple rather than a filter over `MCP_MODES`, because the
 * boundary picklist needs the exact member union. `machine-api-keys.test.ts` recomputes the rule and asserts this
 * list equals it, so a new audience cannot quietly fail to be offered here.
 */
export const MACHINE_API_KEY_GRANTABLE_AUDIENCES = [
  "advanced",
  "default",
  "documents",
  "law",
] as const satisfies readonly McpMode[];

/**
 * What travels in the plugin's `metadata` column.
 *
 * The organization id lives here rather than in `referenceId` because the plugin
 * stores exactly one owner id, and that slot has to hold the **user** id: a
 * machine key resolves to a real principal that holds a `member` row and thus an
 * RLS identity (see `mcp/api-key-auth.ts`). Configuring the plugin with
 * `references: "organization"` would put the org id there instead and leave no
 * user to authorize against.
 *
 * `strictObject` because this is parsed back out of a text column: unknown keys
 * mean the row was written by something other than the current code path, and
 * silently stripping them would hide that.
 */
const metadataFields = {
  organizationId: v.pipe(v.string(), v.nonEmpty()),
  scopes: v.array(machineApiKeyScopeSchema),
};

export const machineApiKeyMetadataSchema = v.union([
  // Existing persisted machine keys have no kind discriminator.
  v.strictObject({
    ...metadataFields,
    kind: v.optional(v.literal(API_KEY_KIND.machine), API_KEY_KIND.machine),
    audience: v.optional(v.picklist(MACHINE_API_KEY_GRANTABLE_AUDIENCES)),
  }),
  v.strictObject({
    organizationId: metadataFields.organizationId,
    kind: v.literal(API_KEY_KIND.personal),
    scopes: v.pipe(
      v.array(v.picklist(PERSONAL_API_KEY_SCOPES)),
      v.minLength(1),
    ),
    audience: v.picklist(PERSONAL_API_KEY_AUDIENCES),
  }),
]);

/**
 * Whether a key may be presented on this audience. An unbound key keeps the
 * behaviour it had before audiences existed.
 */
export const isMachineApiKeyAudienceAllowed = ({
  audience,
  mode,
}: {
  audience: McpMode | undefined;
  mode: McpMode;
}): boolean => audience === undefined || audience === mode;

export type MachineApiKeyMetadata = v.InferOutput<
  typeof machineApiKeyMetadataSchema
>;

/**
 * Permission sets a machine key may carry, parsed back out of the plugin's
 * `permissions` column. The plugin stores an untyped `Record<string, string[]>`;
 * callers re-check the parsed value against the owner's *current* role before
 * trusting it, so this only has to establish the shape.
 *
 * A key keeps the permissions it was issued with, so one stored before a
 * resource was retired still names it. That name grants nothing and is dropped
 * here, which leaves the key with its other permissions; any other unknown name
 * still refuses the key.
 */
export const machineApiKeyPermissionsSchema = v.pipe(
  v.record(v.string(), v.array(v.string())),
  v.transform((permissions) =>
    Object.fromEntries(
      Object.entries(permissions).filter(
        ([resource]) => !RETIRED_PERMISSION_RESOURCES.has(resource),
      ),
    ),
  ),
);

export type MachineApiKeyPermissionsParse =
  | { type: "valid"; permissions: PermissionInput }
  | { type: "empty" }
  | { type: "unknown-resource"; resource: string }
  | { type: "unknown-action"; resource: string; action: string };

/**
 * Validate a permission record against the canonical `statements` map and narrow
 * it to what the permission system accepts.
 *
 * Every resource and action is checked against `statements` rather than being
 * passed through on the assumption that `authorize()` will reject what it does
 * not recognize. An unrecognized name is far more likely to be a typo or a
 * renamed resource than an attack, and silently letting it ride would make a key
 * that *looks* scoped to something actually be scoped to nothing — a permission
 * set that quietly stops restricting is the failure mode worth failing loudly on.
 */
/**
 * Narrows a validated permission record to `PermissionInput`, whose
 * `RequireAtLeastOne` constraint cannot be reached by ordinary control-flow
 * narrowing. Stated as a predicate so the non-empty claim is checked at runtime
 * rather than asserted away.
 */
const hasAtLeastOnePermission = (
  value: Record<string, string[]>,
): value is PermissionInput => Object.keys(value).length > 0;

export const parseMachineApiKeyPermissions = (
  permissions: Record<string, string[]>,
): MachineApiKeyPermissionsParse => {
  const entries = Object.entries(permissions);
  if (entries.length === 0) {
    return { type: "empty" };
  }

  for (const [resource, actions] of entries) {
    // Guard with `Object.hasOwn` before the index read, not a truthy check on
    // its result: a resource named after an inherited key (`constructor`,
    // `__proto__`) would otherwise resolve to a prototype value and make
    // `known.includes(...)` throw a 500 instead of returning the intended
    // unknown-resource result. The `?? undefined` collapses the same
    // inherited-key case the index signature cannot see, so `known` narrows to
    // a real array.
    const known = Object.hasOwn(STATEMENT_ACTIONS, resource)
      ? STATEMENT_ACTIONS[resource]
      : undefined;
    if (!known) {
      return { type: "unknown-resource", resource };
    }
    const unknownAction = actions.find((action) => !known.includes(action));
    if (unknownAction !== undefined) {
      return { type: "unknown-action", resource, action: unknownAction };
    }
  }

  // A type predicate rather than an assertion: every key is a `statements`
  // resource and every action one of its declared actions (checked immediately
  // above), so the only remaining gap against `PermissionInput` is its
  // `RequireAtLeastOne` constraint — which is exactly what the guard states.
  if (!hasAtLeastOnePermission(permissions)) {
    return { type: "empty" };
  }

  return { permissions, type: "valid" };
};

/**
 * Does this credential claim to be a machine key? Purely a shape test on the
 * prefix — it asserts nothing about validity, which only `verifyApiKey` decides.
 */
export const isMachineApiKeyCredential = (credential: string): boolean =>
  credential.startsWith(MACHINE_API_KEY_PREFIX);
