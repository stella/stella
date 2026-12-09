import { panic } from "better-result";
import * as v from "valibot";

const LedgerIdSchema = v.pipe(v.string(), v.minLength(1));

/**
 * Why a surface is not measured yet, as a claim the census checks rather
 * than prose: the claim holds while the entry's section holds it.
 *
 * - `awaits-read-scenario`: the surface declares a read and no read scenario
 *   measures it (an entry for a measured or a write surface fails).
 * - `awaits-write-harness`: the surface declares a write and no scenario
 *   measures it; `note` records what is already known about its work.
 */
const ScalingLedgerSchema = v.strictObject({
  unmeasuredReads: v.array(
    v.strictObject({
      id: LedgerIdSchema,
      reason: v.strictObject({ type: v.literal("awaits-read-scenario") }),
    }),
  ),
  pendingWriteHarness: v.array(
    v.strictObject({
      id: LedgerIdSchema,
      reason: v.strictObject({
        type: v.literal("awaits-write-harness"),
        note: v.optional(v.pipe(v.string(), v.trim(), v.minLength(12))),
      }),
    }),
  ),
});

export type ScalingLedger = v.InferOutput<typeof ScalingLedgerSchema>;

/** The current ledger, every entry's reason typed for its section. */
export const parseTypedScalingLedger = (
  value: unknown,
  label: string,
): ScalingLedger => {
  const parsed = v.safeParse(ScalingLedgerSchema, value);
  return parsed.success
    ? parsed.output
    : panic(`${label} entries must carry the typed reason of their section`);
};

/** Membership needs ids only, so a base written before typed reasons parses. */
const ScalingLedgerMembershipSchema = v.object({
  unmeasuredReads: v.array(v.object({ id: LedgerIdSchema })),
  pendingWriteHarness: v.array(v.object({ id: LedgerIdSchema })),
});

/**
 * A mounted route as the census reads it: the effect its definition
 * declares, never its HTTP method. A `POST` search is a read.
 */
type ScalingRoute = {
  method: string;
  path: string;
  definition: { config: { effect: "read" | "write" | "unverified" } };
};

/** Membership comes from the mounted router, including prefixes and plugins. */
export const apiScalingSurface = (routes: readonly ScalingRoute[]) => {
  const effectById = new Map(
    routes
      .filter(({ path }) => path === "/v1" || path.startsWith("/v1/"))
      .map(({ method, path, definition }) => [
        `${method} ${path}`,
        definition.config.effect,
      ]),
  );
  return {
    // An unverified route may be a read, so its growth is measured as one;
    // only a declared write waits for the write harness.
    reads: [...effectById]
      .filter(([, effect]) => effect !== "write")
      .map(([id]) => id)
      .toSorted(),
    writes: [...effectById]
      .filter(([, effect]) => effect === "write")
      .map(([id]) => id)
      .toSorted(),
  };
};

/** Annotations classify the curated registry; names do not imply read semantics. */
export const mcpScalingSurface = (
  tools: readonly { name: string; annotations: { readOnlyHint: boolean } }[],
) => ({
  reads: tools
    .filter(({ annotations }) => annotations.readOnlyHint)
    .map(({ name }) => name)
    .toSorted(),
  writes: tools
    .filter(({ annotations }) => !annotations.readOnlyHint)
    .map(({ name }) => name)
    .toSorted(),
});

type ScalingCoverageOptions = {
  surface: readonly string[];
  measured: readonly string[];
  exemptions: readonly { id: string }[];
};
export const scalingCoverageViolations = ({
  surface,
  measured,
  exemptions,
}: ScalingCoverageOptions) => {
  const existing = new Set(surface);
  const measuredIds = new Set(measured);
  const exemptIds = new Set(exemptions.map(({ id }) => id));
  return [
    ...surface
      .filter((id) => !measuredIds.has(id) && !exemptIds.has(id))
      .map((id) => `unmeasured: ${id}`),
    ...measured
      .filter((id) => !existing.has(id))
      .map((id) => `stale scenario: ${id}`),
    ...exemptions.flatMap(({ id }) => [
      ...(!existing.has(id) ? [`stale exemption: ${id}`] : []),
      ...(measuredIds.has(id) ? [`remove measured exemption: ${id}`] : []),
    ]),
    ...(exemptIds.size !== exemptions.length ? ["duplicate exemptions"] : []),
    ...(measuredIds.size !== measured.length ? ["duplicate scenarios"] : []),
  ];
};

/** Prefix the sections so moving an entry cannot renew its allowance. */
export const parseScalingLedger = (text: string, label: string): string[] => {
  const parsed = v.safeParse(ScalingLedgerMembershipSchema, JSON.parse(text));
  if (!parsed.success) {
    return panic(
      `${label} must contain reasoned read and write ledger sections`,
    );
  }
  return Object.entries(parsed.output).flatMap(([section, entries]) =>
    entries.map(({ id }) => `${section}:${id}`),
  );
};

type NewWriteRouteAllowanceOptions = {
  /** The ledger entries on the base, section-prefixed. */
  base: readonly string[];
  /** The ledger entries in this change, section-prefixed. */
  current: readonly string[];
  /** The mounted non-GET routes in this change. */
  writes: readonly string[];
};

/**
 * Base entries plus the write routes this change adds to the pending write
 * harness. While no write is measured the census holds every base write route
 * in that section, so a pending entry the base lacks that names a mounted
 * write route is a route this change adds; it may enter with its reason.
 * Read exemptions and existing entries stay shrink-only.
 */
export const withNewWriteRoutes = ({
  base,
  current,
  writes,
}: NewWriteRouteAllowanceOptions): string[] => {
  const known = new Set(base);
  const pendingWrites = new Set(
    writes.map((id) => `pendingWriteHarness:${id}`),
  );
  return [
    ...base,
    ...current.filter((entry) => !known.has(entry) && pendingWrites.has(entry)),
  ];
};

type RehomedBaseEntriesOptions = {
  /** The ledger entries on the base, section-prefixed. */
  base: readonly string[];
  /** The mounted surfaces each section now holds, by declared effect. */
  reads: readonly string[];
  writes: readonly string[];
};

/**
 * Base entries filed in the section the surface's declared effect now
 * selects. A base filed surfaces by HTTP method, so a `POST` read sat among
 * the writes; moving it to the reads renews nothing, while an entry for a
 * surface the change adds still counts as new.
 */
export const rehomedBaseEntries = ({
  base,
  reads,
  writes,
}: RehomedBaseEntriesOptions): string[] => {
  const readIds = new Set(reads);
  const writeIds = new Set(writes);
  return base.map((entry) => {
    const id = entry.slice(entry.indexOf(":") + 1);
    if (readIds.has(id)) {
      return `unmeasuredReads:${id}`;
    }
    return writeIds.has(id) ? `pendingWriteHarness:${id}` : entry;
  });
};

type MethodMovedBaseEntriesOptions = {
  /** Base ledger entries: route ids, optionally section-prefixed. */
  base: readonly string[];
  /** The route ids this change mounts (`METHOD /path`). */
  mounted: readonly string[];
};

/**
 * Base entries of a `GET` route whose input moved from the URL to a `POST`
 * body, renamed to `POST`. The route keeps its path and its handler, so the
 * new method renews nothing. Only that one move carries over: any other
 * method change, a path the change adds, or a path mounted under several
 * methods still counts as new, so no ledger can take in a route it never
 * held.
 */
export const methodMovedBaseEntries = ({
  base,
  mounted,
}: MethodMovedBaseEntriesOptions): string[] => {
  const mountedIds = new Set(mounted);
  const methodsByPath = new Map<string, string[]>();
  for (const id of mounted) {
    const space = id.indexOf(" ");
    if (space !== -1) {
      const routePath = id.slice(space + 1);
      methodsByPath.set(routePath, [
        ...(methodsByPath.get(routePath) ?? []),
        id.slice(0, space),
      ]);
    }
  }
  return base.map((entry) => {
    const space = entry.indexOf(" ");
    const colon = entry.indexOf(":");
    // A section prefix ends before the method; a path's `:param` after it.
    const prefixEnd = colon !== -1 && colon < space ? colon + 1 : 0;
    const id = entry.slice(prefixEnd);
    if (space === -1 || mountedIds.has(id)) {
      return entry;
    }
    const method = id.slice(0, id.indexOf(" "));
    const routePath = id.slice(id.indexOf(" ") + 1);
    const methods = methodsByPath.get(routePath) ?? [];
    return method === "GET" && methods.length === 1 && methods[0] === "POST"
      ? `${entry.slice(0, prefixEnd)}POST ${routePath}`
      : entry;
  });
};
