import * as v from "valibot";

/**
 * What an organization lets the coding agents on its members' computers reach
 * on the internet, beyond their model and stella:
 * - `open`: anything; the organization sets no limit.
 * - `closed`: nothing.
 * - `allowlist`: only the hosts the organization lists.
 * - `ask`: the hosts the organization lists, and any other host only once the
 *   member allows it in the chat, through the turn's approval flow.
 *
 * An administrator sets it; a member cannot change it. Every run carries the
 * value stored when its turn starts, and a harness that cannot keep to it on
 * the member's computer is refused before the prompt is sent.
 */
export const LOCAL_RUN_NETWORK_MODES = [
  "open",
  "closed",
  "allowlist",
  "ask",
] as const;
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

/** Listed hosts: each once, at most the contract's number of them. */
export const localRunNetworkHostListSchema = v.pipe(
  v.array(localRunNetworkDomainSchema),
  v.maxLength(LOCAL_RUN_NETWORK_MAX_DOMAINS),
  v.check(
    (domains) => new Set(domains).size === domains.length,
    "Each host is listed once.",
  ),
);

/** Hosts an allowlist holds: at least one. */
export const localRunNetworkDomainsSchema = v.pipe(
  localRunNetworkHostListSchema,
  v.minLength(1),
);

/** The organization's policy, as stored and as an administrator sets it. */
export const localRunNetworkPolicySchema = v.variant("mode", [
  v.strictObject({ mode: v.literal("open") }),
  v.strictObject({ mode: v.literal("closed") }),
  v.strictObject({
    mode: v.literal("allowlist"),
    domains: localRunNetworkDomainsSchema,
  }),
  v.strictObject({
    mode: v.literal("ask"),
    /** Reached without asking; may be empty. */
    domains: localRunNetworkHostListSchema,
  }),
]);
export type LocalRunNetworkPolicy = v.InferOutput<
  typeof localRunNetworkPolicySchema
>;

/** The modes whose policy lists hosts. */
export const LOCAL_RUN_NETWORK_LISTED_MODES = [
  "allowlist",
  "ask",
] as const satisfies readonly LocalRunNetworkMode[];

const LISTED_MODES: ReadonlySet<LocalRunNetworkMode> = new Set(
  LOCAL_RUN_NETWORK_LISTED_MODES,
);

/** Whether a mode carries a host list. */
export const listsLocalRunNetworkHosts = (mode: LocalRunNetworkMode) =>
  LISTED_MODES.has(mode);

/** The hosts a policy lists; none for a mode that lists none. */
export const localRunNetworkHostsOf = (
  policy: LocalRunNetworkPolicy,
): readonly string[] =>
  policy.mode === "allowlist" || policy.mode === "ask" ? policy.domains : [];

/** Whether the policy limits what a run reaches at all. */
export const limitsLocalRunNetwork = (policy: LocalRunNetworkPolicy) =>
  policy.mode !== "open";
