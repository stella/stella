import * as v from "valibot";

/**
 * What an organization lets the coding agents on its members' computers reach
 * on the internet, beyond their model and stella:
 * - `open`: anything; the organization sets no limit.
 * - `closed`: nothing.
 * - `allowlist`: only the hosts the organization lists.
 *
 * An administrator sets it; a member cannot change it. Every run carries the
 * value stored when its turn starts, and a harness that cannot keep to it on
 * the member's computer is refused before the prompt is sent.
 */
export const LOCAL_RUN_NETWORK_MODES = ["open", "closed", "allowlist"] as const;
export type LocalRunNetworkMode = (typeof LOCAL_RUN_NETWORK_MODES)[number];

/** An organization that never chose a mode sets no limit. */
export const LOCAL_RUN_DEFAULT_NETWORK_MODE =
  "open" satisfies LocalRunNetworkMode;

/** The most hosts one allowlist holds. */
export const LOCAL_RUN_NETWORK_MAX_DOMAINS = 200;

/** A DNS name's longest written form. */
const MAX_DOMAIN_LENGTH = 253;

/**
 * One allowed host: a lowercase DNS name of at least two labels, optionally
 * led by `*.` for every name under it (`*.example.org` allows
 * `api.example.org`, not `example.org`). No scheme, path, port or address:
 * the same entry means the same thing in every harness's sandbox.
 */
const DOMAIN_PATTERN =
  /^(?:\*\.)?(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/u;

export const localRunNetworkDomainSchema = v.pipe(
  v.string(),
  v.maxLength(MAX_DOMAIN_LENGTH),
  v.regex(DOMAIN_PATTERN),
);

/** Hosts an allowlist holds: at least one, each once. */
export const localRunNetworkDomainsSchema = v.pipe(
  v.array(localRunNetworkDomainSchema),
  v.minLength(1),
  v.maxLength(LOCAL_RUN_NETWORK_MAX_DOMAINS),
  v.check(
    (domains) => new Set(domains).size === domains.length,
    "Each host is listed once.",
  ),
);

/** The organization's policy, as stored and as an administrator sets it. */
export const localRunNetworkPolicySchema = v.variant("mode", [
  v.strictObject({ mode: v.literal("open") }),
  v.strictObject({ mode: v.literal("closed") }),
  v.strictObject({
    mode: v.literal("allowlist"),
    domains: localRunNetworkDomainsSchema,
  }),
]);
export type LocalRunNetworkPolicy = v.InferOutput<
  typeof localRunNetworkPolicySchema
>;

/** Whether the policy limits what a run reaches at all. */
export const limitsLocalRunNetwork = (policy: LocalRunNetworkPolicy) =>
  policy.mode !== "open";
