import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { MCP_LIST_ITEM_DETAIL } from "@stll/api-contract/mcp-list-selection";
import { isSafeIdValue } from "@stll/api-contract/safe-id";

import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { isPersistedJsonValue } from "@/api/lib/chat/persisted-message-content";
import type {
  ChatReadTarget,
  ChatRefKind,
  ChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import type { ToolOutputDegradeSource } from "@/api/lib/chat/tool-output-degrade";
import {
  parseStrippingUndeclaredKeys,
  reportToolOutputDegrade,
} from "@/api/lib/chat/tool-output-degrade";
import { containsUuid, maskUuids } from "@/api/lib/chat/uuid-mask";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  brandPersistedContactId,
  brandPersistedEntityId,
  brandPersistedPropertyId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

import {
  CHAT_PROJECTION_METADATA_KEY,
  getProjectionBranchSource,
  getSelectedProjectionBranch,
} from "./projection-fields";
import type { ChatProjectionSchema } from "./projection-fields";

export {
  contentText,
  passthroughId,
  publicUrl,
  projectionBranch,
  strippedObject,
  textWithRefs,
} from "./projection-fields";
export type { ChatProjectionSchema } from "./projection-fields";
export type { ChatRefKind as RegistryRefKind } from "@/api/lib/chat/ref-registry";

/**
 * Chat projection schemas: one Valibot `strictObject` per converted tool that
 * describes exactly what the chat surface forwards, with each id-bearing
 * field's chat semantics attached via `v.metadata`. `projectForChat` applies a
 * schema in a single pass: one strict parse (an unknown handler field is
 * stripped and reported as a defect, structurally unable to reach the model),
 * then one walk over the parsed value guided by the same annotations that
 * strips declared fields, hydrates tenant UUIDs into chat refs, and enforces
 * the "no raw tenant UUID reaches the model" invariant together — so the shape
 * and its ref decisions cannot drift apart the way a hand-maintained path list
 * can.
 *
 * Lives in `lib/` rather than the chat handler slice because the MCP tool
 * handlers (`@/api/mcp/*-tools.ts`) import their own projection to tie payload
 * literals at compile time. handlers -> lib is the only correct direction: the
 * reverse would make the shared MCP core depend on the chat slice, and
 * `lib-to-handler-imports` is a ratcheted metric. Keep this module's imports
 * limited to `@/api/lib/*`, valibot, and better-result so that stays true.
 */

// --- Ref vocabulary -----------------------------------------------------------
// The id-kind types the annotations carry. They live here (not in
// ref-field-map.ts) so this module has no import back into the map and the
// module graph stays cycle-free; the map imports the vocabulary from here.

/**
 * The four tenant-content id kinds the chat ref registry mediates. Re-exported
 * from `ref-registry.ts` rather than restated: the registry is the lowest
 * module that must know all four (it keys one ref state per kind), and a second
 * declaration here would be a hand-maintained mirror of that set.
 */
type RegistryRefKind = ChatRefKind;

export type SimpleRefKind = Exclude<RegistryRefKind, "entity">;

/**
 * How an entity output ref recovers its owning workspace id, which
 * `toEntityRef` needs alongside the entity id. MCP handlers name these fields
 * differently per tool (a sibling `workspaceId`, a fixed `matter.id`, or the
 * tool's resolved `matter_id` input), so the source is declared per field
 * rather than guessed from key names.
 */
export type EntityWorkspaceSource =
  | { from: "sibling"; key: string }
  | { from: "outputPath"; path: string }
  | { from: "inputParam"; param: string }
  // The output entity is a *different* entity than the request's own entity
  // input named by `param`, but is validated (at write time, outside this
  // orchestrator) to share its workspace, e.g. a task's linked entities. The
  // workspace is the one already resolved when `param`'s ref was dehydrated,
  // not a fresh lookup.
  | { from: "inputEntityWorkspace"; param: string }
  // The output entity IS the request's own entity input; the orchestrator
  // reuses the ref it dehydrated on the way in, so no workspace lookup runs.
  | { from: "inputEntity"; param: string };

/**
 * One UUID-bearing output path and the tenant ref kind it carries. `path` uses
 * the same `a.b` / `a[].b` grammar as the egress text-field specs. Entity
 * fields additionally declare where their owning workspace id lives.
 */
export type OutputRefField =
  | { kind: SimpleRefKind; path: string }
  | { kind: "entity"; path: string; workspace: EntityWorkspaceSource };

/**
 * The three output-side path lists derived from a projection schema's
 * annotations. The forward runtime transform (`projectForChat`) walks the
 * annotations directly; persistence resolution consumes `outputRefs` as the
 * inverse path policy. The contract corpus also derives all three lists to
 * prove its fixtures exercise every declared ref path and that every declared
 * strip path is absent from the projected payload (its anti-vacuity guard).
 */
export type RefMediationLists = {
  outputRefs: readonly OutputRefField[];
  /**
   * UUID-bearing output paths intentionally left un-refed: non-tenant handles
   * (user/invoice/template/audit/public-corpus ids) or opaque cursors. These
   * are the positions licensed to survive the runtime UUID invariant; an
   * `outputRefs` path is deliberately NOT part of it — hydration must have
   * already rewritten it, so a uuid still there fails closed.
   */
  passthroughIdPaths: readonly string[];
  /**
   * Output paths carrying a publisher-owned URL (a court's decision portal, a
   * legislature's gazette) that may embed a UUID assigned by that external
   * publisher. Forwarded verbatim and, like `passthroughIdPaths`, licensed to
   * survive the runtime UUID invariant — the embedded id is never a Stella
   * tenant id.
   */
  publicUrlPaths: readonly string[];
  /**
   * Output paths deleted from the chat projection before the payload reaches
   * the model: ids other surfaces need (web-UI field/file plumbing handles)
   * that chat cannot act on.
   */
  stripPaths: readonly string[];
};

// --- Annotated field wrappers ---------------------------------------------------

/**
 * The chat semantics one projected field carries, stored under
 * `CHAT_PROJECTION_METADATA_KEY` in the field schema's `v.metadata` pipe item
 * and read back by the schema walker below.
 */
const workspaceSourceSchema = v.variant("from", [
  v.strictObject({ from: v.literal("sibling"), key: v.string() }),
  v.strictObject({ from: v.literal("outputPath"), path: v.string() }),
  v.strictObject({ from: v.literal("inputParam"), param: v.string() }),
  v.strictObject({
    from: v.literal("inputEntityWorkspace"),
    param: v.string(),
  }),
  v.strictObject({ from: v.literal("inputEntity"), param: v.string() }),
]);

const annotationSchema = v.variant("role", [
  v.strictObject({
    role: v.literal("ref"),
    kind: v.picklist(["matter", "contact", "property"]),
  }),
  v.strictObject({
    role: v.literal("entityRef"),
    workspace: workspaceSourceSchema,
  }),
  v.strictObject({ role: v.literal("passthroughId") }),
  v.strictObject({ role: v.literal("publicUrl") }),
  v.strictObject({ role: v.literal("contentText") }),
  v.strictObject({ role: v.literal("textWithRefs") }),
  v.strictObject({ role: v.literal("strip") }),
  v.strictObject({ role: v.literal("json") }),
]);

type ChatProjectionAnnotation = v.InferOutput<typeof annotationSchema>;

type SimpleRefId<TKind extends SimpleRefKind> = {
  contact: SafeId<"contact">;
  matter: SafeId<"workspace">;
  property: SafeId<"property">;
}[TKind];

/** A tenant id field hydrated into a `mat_N`/`contact_N`/`prop_N` chat ref. */
export const chatRef = <TKind extends SimpleRefKind>(kind: TKind) =>
  v.pipe(
    v.custom<SimpleRefId<TKind>>(
      (value) => typeof value === "string" && isSafeIdValue(value),
      `Expected a ${kind} identifier`,
    ),
    v.metadata({ [CHAT_PROJECTION_METADATA_KEY]: { role: "ref", kind } }),
  );

/**
 * A tenant entity id field hydrated into an `ent_N` chat ref, declaring where
 * its owning workspace id is recovered from.
 */
export const chatEntityRef = (workspace: EntityWorkspaceSource) =>
  v.pipe(
    v.custom<SafeId<"entity">>(
      (value) => typeof value === "string" && isSafeIdValue(value),
      "Expected an entity identifier",
    ),
    v.metadata({
      [CHAT_PROJECTION_METADATA_KEY]: { role: "entityRef", workspace },
    }),
  );

/**
 * A field other surfaces need but chat deletes from the projection before the
 * payload reaches the model (web-UI field/file plumbing handles). `v.unknown()`
 * base: the strict parse admits it at its declared key, then the derived
 * `stripPaths` remove it.
 */
export const strippedField = () =>
  v.pipe(
    v.unknown(),
    v.metadata({ [CHAT_PROJECTION_METADATA_KEY]: { role: "strip" } }),
  );

/**
 * A free-form JSON subtree the schema cannot enumerate by path: public-source
 * jsonb (`decision.metadata`), an external API envelope (BOE sections,
 * registry `details`), or a structural config with no stable leaf grammar
 * (playbook ask content, condition ASTs). Its annotation tells the walker to
 * record no mediation paths but to scan every nested string for unlicensed
 * UUIDs. A UUID-shaped value therefore fails closed exactly as it did under
 * the hand-written entries, which never enumerated these subtrees either. The
 * schema also proves that the subtree is canonical JSON, so direct typed
 * execution cannot smuggle cycles, bigint, functions, symbols, or non-finite
 * numbers past the former MCP serialization boundary.
 */
export const unenumeratedJson = () =>
  v.pipe(
    v.unknown(),
    v.rawTransform(({ addIssue, dataset, NEVER }) => {
      if (!isPersistedJsonValue(dataset.value)) {
        addIssue({ message: "Expected a canonical JSON value" });
        return NEVER;
      }
      return dataset.value;
    }),
    v.metadata({ [CHAT_PROJECTION_METADATA_KEY]: { role: "json" } }),
  );

/**
 * `unenumeratedJson` for a field whose source declares a list of opaque
 * items (`unknown[]`): the list is checked, each item is scanned the same way.
 */
export const unenumeratedJsonList = () =>
  v.pipe(
    v.array(v.unknown()),
    v.rawTransform(({ addIssue, dataset, NEVER }) => {
      if (!isPersistedJsonValue(dataset.value)) {
        addIssue({ message: "Expected a canonical JSON list" });
        return NEVER;
      }
      return dataset.value;
    }),
    v.metadata({ [CHAT_PROJECTION_METADATA_KEY]: { role: "json" } }),
  );

// --- Schema AST walking ---------------------------------------------------------
// Valibot schemas are plain objects: `v.pipe` spreads its base schema and adds
// a `pipe` array whose items include `{ type: "metadata", metadata }` actions;
// wrappers carry `wrapped`; objects carry `entries`; arrays carry `item`;
// unions/variants carry `options`. The walker reads that runtime AST through
// structural guards, so it needs no valibot generics at all.

const isSchemaNode = (value: unknown): value is v.GenericSchema =>
  isRecord(value) &&
  value["kind"] === "schema" &&
  typeof value["type"] === "string";

// Memoized per schema node: `projectForChat` reads annotations on every
// request's walk, and a node's annotation never changes after construction.
// `null` records a node checked and found unannotated.
const annotationCache = new WeakMap<
  Record<string, unknown>,
  ChatProjectionAnnotation | null
>();

/** Read the chat annotation off a schema node's metadata pipe items, if any. */
const readAnnotation = (
  node: Record<string, unknown>,
): ChatProjectionAnnotation | undefined => {
  const cached = annotationCache.get(node);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const annotation = parseAnnotation(node);
  annotationCache.set(node, annotation ?? null);
  return annotation;
};

const parseAnnotation = (
  node: Record<string, unknown>,
): ChatProjectionAnnotation | undefined => {
  const pipe = node["pipe"];
  if (!Array.isArray(pipe)) {
    return undefined;
  }
  for (const item of pipe) {
    if (!isRecord(item) || item["type"] !== "metadata") {
      continue;
    }
    const metadata = item["metadata"];
    if (!isRecord(metadata)) {
      continue;
    }
    const raw = metadata[CHAT_PROJECTION_METADATA_KEY];
    if (raw === undefined) {
      continue;
    }
    const parsed = v.safeParse(annotationSchema, raw);
    if (!parsed.success) {
      panic("chat projection metadata does not match the annotation shape");
    }
    return parsed.output;
  }
  return undefined;
};

const WRAPPER_TYPES = new Set([
  "optional",
  "exact_optional",
  "nullable",
  "nullish",
  "undefinedable",
  "non_optional",
  "non_nullable",
  "non_nullish",
]);

const OBJECT_TYPES = new Set([
  "object",
  "strict_object",
  "loose_object",
  "object_with_rest",
]);

const UNION_TYPES = new Set(["union", "variant"]);

const asSchemaNode = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : panic("expected a valibot schema node");

/**
 * Whether a list holds `contentText`: the one annotation an array item may
 * carry. Text is masked where it stands, so no path has to address it; an id
 * needs one, and the path grammar cannot name a single item.
 */
const isContentTextItem = (item: Record<string, unknown>): boolean => {
  const annotation = readFieldAnnotation(item);
  if (annotation === undefined) {
    return false;
  }
  return annotation.role === "contentText"
    ? true
    : panic(
        "the ref path grammar cannot address annotated array items; annotate an object field instead",
      );
};

/**
 * Document or record text: a UUID inside it is content, not a handle, so it
 * is masked in place and the rest of the text is kept.
 */
const projectContentText = (value: unknown): unknown =>
  typeof value === "string" ? maskUuids(value) : value;

type AnnotationVisitor = (
  path: string,
  annotation: ChatProjectionAnnotation,
) => void;

/**
 * Walk one object-field value schema under `key`, recording annotated leaves
 * in the `a.b` / `a[].b` grammar the derived lists use. Wrappers are
 * transparent; an array descends as `key[]` into its item; unions merge every
 * option's contributions (the grammar has no discriminator — the paths are
 * allowlists, so a path only one variant produces is simply absent from the
 * other variant's payloads).
 */
const walkFieldSchema = (
  value: unknown,
  segments: readonly string[],
  key: string,
  visit: AnnotationVisitor,
): void => {
  const node = asSchemaNode(value);
  const annotation = readAnnotation(node);
  if (annotation !== undefined) {
    visit([...segments, key].join("."), annotation);
    return;
  }
  if (typeof node["type"] === "string" && WRAPPER_TYPES.has(node["type"])) {
    walkFieldSchema(node["wrapped"], segments, key, visit);
    return;
  }
  if (node["type"] === "array") {
    const item = asSchemaNode(node["item"]);
    if (isContentTextItem(item)) {
      return;
    }
    walkContainerSchema(item, [...segments, `${key}[]`], visit);
    return;
  }
  walkContainerSchema(node, [...segments, key], visit);
};

/** Walk a non-leaf schema (object, union, wrapped container) at `segments`. */
const walkContainerSchema = (
  value: unknown,
  segments: readonly string[],
  visit: AnnotationVisitor,
): void => {
  const node = asSchemaNode(value);
  const nodeType = node["type"];
  if (typeof nodeType !== "string") {
    panic("valibot schema node has no type");
  }
  if (WRAPPER_TYPES.has(nodeType)) {
    walkContainerSchema(node["wrapped"], segments, visit);
    return;
  }
  if (UNION_TYPES.has(nodeType)) {
    const options = node["options"];
    if (!Array.isArray(options)) {
      panic("union schema node has no options array");
    }
    for (const option of options) {
      if (!isSchemaNode(option)) {
        panic("union option is not a valibot schema");
      }
      if (getProjectionBranchSource(option) === undefined) {
        panic(
          "chat projection union option is not wrapped in projectionBranch",
        );
      }
      walkContainerSchema(option, segments, visit);
    }
    return;
  }
  if (OBJECT_TYPES.has(nodeType)) {
    const entries = node["entries"];
    if (!isRecord(entries)) {
      panic("object schema node has no entries record");
    }
    for (const [key, child] of Object.entries(entries)) {
      walkFieldSchema(child, segments, key, visit);
    }
    return;
  }
  if (nodeType === "array") {
    panic("the ref path grammar cannot address nested arrays");
  }
  if (nodeType === "unknown") {
    panic(
      "unknown chat projection fields must use strippedField or unenumeratedJson",
    );
  }
  // A scalar leaf (string/number/boolean/literal/picklist/null):
  // ordinary data, nothing to record.
};

// --- Deriving the mediation lists -------------------------------------------------

const sameRefField = (a: OutputRefField, b: OutputRefField): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

const buildMediationLists = (
  schema: ChatProjectionSchema,
): RefMediationLists => {
  const outputRefsByPath = new Map<string, OutputRefField>();
  const passthroughIdPaths = new Set<string>();
  const publicUrlPaths = new Set<string>();
  const stripPaths = new Set<string>();

  const recordRefField = (field: OutputRefField): void => {
    const existing = outputRefsByPath.get(field.path);
    if (existing !== undefined && !sameRefField(existing, field)) {
      panic(
        `conflicting chat projection annotations at output path ${field.path}`,
      );
    }
    outputRefsByPath.set(field.path, field);
  };

  walkContainerSchema(schema, [], (path, annotation) => {
    switch (annotation.role) {
      case "ref": {
        recordRefField({ kind: annotation.kind, path });
        break;
      }
      case "entityRef": {
        recordRefField({
          kind: "entity",
          path,
          workspace: annotation.workspace,
        });
        break;
      }
      case "passthroughId": {
        passthroughIdPaths.add(path);
        break;
      }
      case "publicUrl": {
        publicUrlPaths.add(path);
        break;
      }
      case "strip": {
        stripPaths.add(path);
        break;
      }
      case "json":
      case "textWithRefs":
      case "contentText": {
        break;
      }
      default: {
        annotation satisfies never;
        panic(`Unhandled annotation: ${String(annotation)}`);
      }
    }
  });

  return {
    outputRefs: [...outputRefsByPath.values()],
    passthroughIdPaths: [...passthroughIdPaths],
    publicUrlPaths: [...publicUrlPaths],
    stripPaths: [...stripPaths],
  };
};

const mediationListsCache = new WeakMap<
  ChatProjectionSchema,
  RefMediationLists
>();

/**
 * Mechanically derive a converted tool's `outputRefs`/`passthroughIdPaths`/
 * `publicUrlPaths`/`stripPaths` from its projection schema's annotations. `projectForChat`
 * reads annotations directly; reverse persistence resolution consumes the
 * ref paths, and the contract corpus consumes all paths for its
 * declared-vs-exercised anti-vacuity guard. Memoized per schema.
 */
export const deriveRefMediationEntry = (
  schema: ChatProjectionSchema,
): RefMediationLists => {
  const cached = mediationListsCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const lists = buildMediationLists(schema);
  mediationListsCache.set(schema, lists);
  return lists;
};

// --- Applying a projection schema ---------------------------------------------------

/**
 * A payload that failed its projection schema: a declared field is missing or
 * changed shape (undeclared fields alone are stripped, not refused). Carries
 * only the dot-paths of the issues, never any payload value, so it can reach
 * telemetry without leaking what it refused.
 */
type ProjectionSchemaViolation = { issuePaths: readonly string[] };

/** Normalize a valibot issue path into the map's `a.b` / `a[].b` grammar. */
const issueRefPath = (issue: v.BaseIssue<unknown>): string => {
  const segments: string[] = [];
  for (const item of issue.path ?? []) {
    if (typeof item.key === "number") {
      const last = segments.pop();
      if (last !== undefined) {
        segments.push(last.endsWith("[]") ? last : `${last}[]`);
      }
      continue;
    }
    segments.push(String(item.key));
  }
  // A dynamic key can be an id; failure telemetry carries the path masked.
  return segments.length > 0 ? maskUuids(segments.join(".")) : "(root)";
};

/**
 * Collect the leaf paths of an issue tree. A union/variant that matched no
 * option emits one top-level issue whose specifics live in its nested
 * `issues`; the leaves carry the paths worth logging.
 */
const collectIssuePaths = (
  issue: v.BaseIssue<unknown>,
  paths: string[],
): void => {
  if (issue.issues !== undefined && issue.issues.length > 0) {
    for (const nested of issue.issues) {
      collectIssuePaths(nested, paths);
    }
    return;
  }
  paths.push(issueRefPath(issue));
};

/**
 * Strict-parse a tool payload against its projection schema. The parse is the
 * structural guarantee: an unknown key anywhere in the declared object tree —
 * a field nobody classified — never reaches the annotation walk. A payload
 * whose only violation is such keys is stripped of them and re-parsed (the
 * shared degrade, `parseStrippingUndeclaredKeys`), with their paths returned
 * for the defect report; any missing or invalid declared field still fails.
 * On failure the violation carries issue paths only.
 */
const strictParseProjection = ({
  payload,
  schema,
}: {
  schema: ChatProjectionSchema;
  payload: unknown;
}): Result<
  { output: Record<string, unknown>; undeclaredPaths: readonly string[] },
  ProjectionSchemaViolation
> => {
  const parsed = parseStrippingUndeclaredKeys(schema, payload);
  if (Result.isOk(parsed)) {
    return Result.ok(parsed.value);
  }
  const issuePaths: string[] = [];
  for (const issue of parsed.error.issues) {
    collectIssuePaths(issue, issuePaths);
  }
  return Result.err({ issuePaths: [...new Set(issuePaths)] });
};

// --- Projecting a payload for chat ---------------------------------------------------
// `projectForChat` is the single output-side transform for a projected tool
// payload: one strict parse, then one walk over the parsed value guided by the
// schema's annotations. The walk strips `strippedField` leaves, hydrates
// `chatRef`/`chatEntityRef` leaves into chat refs, forwards `passthroughId`
// leaves and `unenumeratedJson` subtrees, and enforces the terminal "no raw
// tenant UUID reaches the model" invariant, all in the same pass.

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuidString = (value: unknown): value is string =>
  typeof value === "string" && UUID_REGEX.test(value);

/**
 * What input dehydration resolved, carried into the output walk so entity
 * refs can be minted (or reused) without fresh lookups. Produced by
 * `dehydrateRefs` in `ref-mediation.ts`.
 */
export type DehydratedInput = {
  args: Record<string, unknown>;
  /** Resolved workspace uuid per matter input param, for entity output refs. */
  resolvedMatterParams: Record<string, SafeId<"workspace">>;
  /**
   * Resolved workspace uuid per entity input param, for output entities that
   * are *different* from the input entity but share its workspace (e.g. a
   * task's linked entities). `resolvedMatterParams` covers the reverse case
   * (workspace named directly); this covers the entity-ref case, where the
   * workspace is recovered from the ref the caller already resolved rather
   * than from a fresh lookup.
   */
  resolvedEntityParams: Record<string, SafeId<"workspace">>;
  /** entity uuid -> the ref it was dehydrated from, for reuse on output. */
  dehydratedEntityRefs: Map<string, string>;
  /** Every document and matter the call's input refs resolved to. */
  inputTargets: readonly ChatReadTarget[];
};

/**
 * Surfaced to the model when a converted tool's payload fails its projection
 * schema's strict parse: a declared field is missing or changed shape. (A
 * field nobody classified alone is stripped and reported, not refused.) The
 * parse fires before any field can be forwarded.
 */
export const PROJECTION_SCHEMA_FAILURE_MESSAGE =
  "The tool result did not match the shape the chat projection declares " +
  "for this tool. This is a server-side defect, not a problem with your " +
  "input; do not retry this call.";

/** Sentinel a `strippedField` leaf projects to; the object builder omits it. */
const OMITTED = Symbol("stripped-from-chat-projection");

/**
 * The state one projection walk threads through its recursion. `raw` is the
 * pristine parse output the walk never mutates (hydrated values go into
 * freshly built containers), so `sibling`/`outputPath` workspace sources
 * always read the raw handler values — the guarantee the previous two-pass
 * hydration provided by ordering entity refs before matter refs, which would
 * otherwise overwrite a sibling workspace UUID with a `mat_N` ref before the
 * entity ref could be minted.
 */
type ProjectWalkContext = {
  raw: Record<string, unknown>;
  refRegistry: ChatRefRegistry;
  dehydration: DehydratedInput;
  onRefTarget: ((target: ChatReadTarget) => void) | undefined;
  /**
   * Offending paths of the terminal UUID invariant, recorded during the walk:
   * a UUID-bearing string at any position not licensed by a `passthroughId`
   * or `contentText` annotation. A data string (an ordinary declared field,
   * an unenumerated subtree) is masked in place; a ref leaf hydration could
   * not rewrite is dropped (`OMITTED`), because masking a handle would
   * fabricate one. Paths only, never values.
   */
  uuidViolations: string[];
};

/**
 * Record a violation if a string leaf carries a UUID anywhere in it, and say
 * whether it did so the caller drops the handle leaf. A substring match (not
 * just a bare-UUID exact match) so a UUID embedded inside a longer string (a
 * url, free text) is still caught.
 */
const recordUuidLeaf = (
  ctx: ProjectWalkContext,
  value: unknown,
  segments: readonly string[],
): boolean => {
  if (typeof value === "string" && containsUuid(value)) {
    ctx.uuidViolations.push(segments.join("."));
    return true;
  }
  return false;
};

/**
 * Forward a data string leaf: each UUID inside it is masked and the rest of
 * the text kept, so an unclassified id costs the model the id, never the
 * surrounding data. The path is still reported: an id in an unannotated
 * field is a projection defect (it should be a ref or `contentText`).
 */
const maskUuidLeaf = (
  ctx: ProjectWalkContext,
  value: unknown,
  segments: readonly string[],
): unknown =>
  recordUuidLeaf(ctx, value, segments) && typeof value === "string"
    ? maskUuids(value)
    : value;

/**
 * Mask the UUIDs in an object's keys. Id-free keys are reserved first, so a
 * masked key that would collide with any other key gets a numbered variant
 * (`[id]`, `[id] (2)`) and no entry overwrites another.
 */
const maskUuidKeys = (keys: readonly string[]): Map<string, string> => {
  const taken = new Set(keys.filter((key) => !containsUuid(key)));
  const projected = new Map<string, string>();
  for (const key of keys) {
    if (!containsUuid(key)) {
      projected.set(key, key);
      continue;
    }
    const masked = maskUuids(key);
    let candidate = masked;
    for (let suffix = 2; taken.has(candidate); suffix += 1) {
      candidate = `${masked} (${suffix})`;
    }
    taken.add(candidate);
    projected.set(key, candidate);
  }
  return projected;
};

/**
 * Forward an `unenumeratedJson` subtree: every string inside, keys included,
 * stays subject to the UUID invariant, unlicensed, and each id is masked in
 * place. Paths use the masked keys and the same `a.b` / `a[].b` grammar as
 * the rest of the walk (arrays collapsed to a `[]` suffix on their key).
 */
const scrubUnenumerated = (
  ctx: ProjectWalkContext,
  node: unknown,
  segments: readonly string[],
): unknown => {
  if (typeof node === "string") {
    return maskUuidLeaf(ctx, node, segments);
  }
  if (Array.isArray(node)) {
    return node.map((item: unknown) => scrubUnenumerated(ctx, item, segments));
  }
  if (!isRecord(node)) {
    return node;
  }
  const entries = Object.entries(node);
  const keys = maskUuidKeys(entries.map(([key]) => key));
  return Object.fromEntries(
    entries.map(([key, value]) => {
      const projectedKey = keys.get(key) ?? panic("key mask skipped a key");
      if (projectedKey !== key) {
        ctx.uuidViolations.push([...segments, projectedKey].join("."));
      }
      return [
        projectedKey,
        scrubUnenumerated(ctx, value, [
          ...segments,
          Array.isArray(value) ? `${projectedKey}[]` : projectedKey,
        ]),
      ];
    }),
  );
};

/** Read the first scalar a (non-array) dotted path resolves to in `raw`. */
const readRawScalar = (ctx: ProjectWalkContext, path: string): unknown =>
  readOutputPath(ctx.raw, path);

/**
 * What an `outputPath` workspace source names in a raw payload. A numeric
 * segment is a position in an array (`tasks.0.matterId`), for a page that
 * serves one record in full.
 */
export const readOutputPath = (root: unknown, path: string): unknown => {
  let cursor: unknown = root;
  for (const key of path.split(".")) {
    if (Array.isArray(cursor)) {
      const index = parseIntegerToken(key, { sign: "unsigned" }).unwrapOr(null);
      cursor = index === null ? undefined : cursor.at(index);
    } else if (isRecord(cursor)) {
      cursor = cursor[key];
    } else {
      return undefined;
    }
  }
  return cursor;
};

const resolveEntityWorkspaceUuid = (
  ctx: ProjectWalkContext,
  workspace: EntityWorkspaceSource,
  container: Record<string, unknown>,
): unknown => {
  switch (workspace.from) {
    case "sibling": {
      // Reads the RAW container, untouched by hydration in this same walk.
      return container[workspace.key];
    }
    case "outputPath": {
      return readRawScalar(ctx, workspace.path);
    }
    case "inputParam": {
      return ctx.dehydration.resolvedMatterParams[workspace.param];
    }
    case "inputEntityWorkspace": {
      return ctx.dehydration.resolvedEntityParams[workspace.param];
    }
    case "inputEntity": {
      // The output entity is the request's own entity input; its ref comes
      // from the reuse map in `projectEntityLeaf`, never a workspace lookup.
      return undefined;
    }
    default: {
      workspace satisfies never;
      return panic(`Unhandled workspace: ${String(workspace)}`);
    }
  }
};

type ProjectEntityLeafArgs = {
  ctx: ProjectWalkContext;
  value: unknown;
  container: Record<string, unknown>;
  workspace: EntityWorkspaceSource;
  segments: readonly string[];
};

const projectEntityLeaf = ({
  ctx,
  value,
  container,
  workspace,
  segments,
}: ProjectEntityLeafArgs): unknown => {
  if (!isUuidString(value)) {
    // Not an exact UUID (an opaque or already-shaped value): forwarded, but
    // a leaf with an embedded UUID substring is dropped.
    return recordUuidLeaf(ctx, value, segments) ? OMITTED : value;
  }

  // The output entity IS one the request named on input: reuse the ref already
  // minted for it, so no workspace lookup is needed.
  // It is already among `dehydration.inputTargets`, so it is not reported.
  const reused = ctx.dehydration.dehydratedEntityRefs.get(value);
  if (reused !== undefined) {
    return reused;
  }

  const workspaceUuid = resolveEntityWorkspaceUuid(ctx, workspace, container);
  if (!isUuidString(workspaceUuid)) {
    // Owning workspace not recoverable for this field: refusing to mint a ref
    // against a guessed workspace leaves the raw UUID at an entity-ref
    // position, which the terminal invariant never licenses: dropped.
    ctx.uuidViolations.push(segments.join("."));
    return OMITTED;
  }

  const target = {
    entityId: brandPersistedEntityId(value),
    workspaceId: brandPersistedWorkspaceId(workspaceUuid),
  };
  ctx.onRefTarget?.({ kind: "entity", target });
  return ctx.refRegistry.toEntityRef(target);
};

type ProjectRefLeafArgs = {
  ctx: ProjectWalkContext;
  value: unknown;
  kind: SimpleRefKind;
  segments: readonly string[];
};

const projectRefLeaf = ({
  ctx,
  value,
  kind,
  segments,
}: ProjectRefLeafArgs): unknown => {
  if (!isUuidString(value)) {
    return recordUuidLeaf(ctx, value, segments) ? OMITTED : value;
  }
  switch (kind) {
    case "matter": {
      const workspaceId = brandPersistedWorkspaceId(value);
      ctx.onRefTarget?.({ kind: "matter", workspaceId });
      return ctx.refRegistry.toMatterRef(workspaceId);
    }
    case "contact": {
      return ctx.refRegistry.toContactRef(brandPersistedContactId(value));
    }
    case "property": {
      return ctx.refRegistry.toPropertyRef(brandPersistedPropertyId(value));
    }
    default: {
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
    }
  }
};

/**
 * Recover the branch proof recorded while Valibot produced this canonical
 * object. Every union/variant option must use `projectionBranch`; accepting an
 * unmarked branch would make its annotation policy unknowable without a
 * second parse, so it is an impossible projection-schema state.
 */
const selectUnionOption = (
  unionNode: Record<string, unknown>,
  value: unknown,
): v.GenericSchema => {
  const options = unionNode["options"];
  if (!Array.isArray(options)) {
    panic("union schema node has no options array");
  }
  if (!isRecord(value)) {
    return panic("chat projection unions must contain object branches");
  }
  const selected = getSelectedProjectionBranch(value);
  if (selected === undefined) {
    return panic("parsed projection union value has no branch proof");
  }
  for (const option of options) {
    if (!isSchemaNode(option)) {
      panic("union option is not a valibot schema");
    }
    const source = getProjectionBranchSource(option);
    if (source === undefined) {
      panic("chat projection union option is not wrapped in projectionBranch");
    }
    if (source === selected) {
      return source;
    }
  }
  return panic("projection branch proof does not belong to its union");
};

type ProjectFieldArgs = {
  ctx: ProjectWalkContext;
  node: unknown;
  value: unknown;
  container: Record<string, unknown>;
  segments: readonly string[];
  key: string;
};

/**
 * A field's annotation, read through transparent wrappers
 * (optional/nullable/...): chat semantics attach to the field, not to a
 * particular wrapping, so `v.optional(strippedField())` strips exactly like a
 * bare `strippedField()` even when the present value is null.
 */
const readFieldAnnotation = (
  node: Record<string, unknown>,
): ReturnType<typeof readAnnotation> => {
  const annotation = readAnnotation(node);
  if (annotation !== undefined) {
    return annotation;
  }
  const nodeType = node["type"];
  if (typeof nodeType === "string" && WRAPPER_TYPES.has(nodeType)) {
    return readFieldAnnotation(asSchemaNode(node["wrapped"]));
  }
  return undefined;
};

/**
 * Project one object-field value. Annotated leaves get their chat semantics
 * applied here, where the RAW containing object is in hand for `sibling`
 * workspace sources; everything else descends structurally.
 */
const projectField = ({
  ctx,
  node,
  value,
  container,
  segments,
  key,
}: ProjectFieldArgs): unknown => {
  const schemaNode = asSchemaNode(node);
  const annotation = readFieldAnnotation(schemaNode);
  if (annotation !== undefined) {
    switch (annotation.role) {
      case "strip": {
        return OMITTED;
      }
      case "passthroughId": {
        // Licensed to survive verbatim, UUID-shaped or not.
        return value;
      }
      case "publicUrl": {
        // A publisher-owned URL: forwarded verbatim, its embedded id (if any)
        // never a Stella tenant id.
        return value;
      }
      case "contentText": {
        return projectContentText(value);
      }
      case "textWithRefs": {
        return typeof value === "string"
          ? maskUuids(ctx.refRegistry.hydrateAssistantTextRefs(value))
          : value;
      }
      case "json": {
        const segment = Array.isArray(value) ? `${key}[]` : key;
        return scrubUnenumerated(ctx, value, [...segments, segment]);
      }
      case "ref": {
        return projectRefLeaf({
          ctx,
          kind: annotation.kind,
          segments: [...segments, key],
          value,
        });
      }
      case "entityRef": {
        return projectEntityLeaf({
          container,
          ctx,
          segments: [...segments, key],
          value,
          workspace: annotation.workspace,
        });
      }
      default: {
        annotation satisfies never;
        return panic(`Unhandled annotation: ${String(annotation)}`);
      }
    }
  }

  const nodeType = schemaNode["type"];
  if (typeof nodeType === "string" && WRAPPER_TYPES.has(nodeType)) {
    if (value === null || value === undefined) {
      return value;
    }
    return projectField({
      container,
      ctx,
      key,
      node: schemaNode["wrapped"],
      segments,
      value,
    });
  }
  if (nodeType === "array") {
    if (!Array.isArray(value)) {
      panic("array projection schema admitted a non-array value");
    }
    const item = asSchemaNode(schemaNode["item"]);
    if (isContentTextItem(item)) {
      return value.map(projectContentText);
    }
    const itemSegments = [...segments, `${key}[]`];
    // Items are never dropped: a data string is masked in place and a
    // dropped handle leaves only its own key inside an object item.
    return value.map((entry) => projectValue(ctx, item, entry, itemSegments));
  }
  if (nodeType === "unknown") {
    return panic(
      "unknown chat projection fields must use strippedField or unenumeratedJson",
    );
  }
  return projectValue(ctx, schemaNode, value, [...segments, key]);
};

/** Project a non-field position: a union option, object, or array item. */
const projectValue = (
  ctx: ProjectWalkContext,
  node: unknown,
  value: unknown,
  segments: readonly string[],
): unknown => {
  const schemaNode = asSchemaNode(node);
  if (readAnnotation(schemaNode) !== undefined) {
    panic("chat projection annotations must sit on object fields");
  }
  const nodeType = schemaNode["type"];
  if (typeof nodeType !== "string") {
    panic("valibot schema node has no type");
  }
  if (WRAPPER_TYPES.has(nodeType)) {
    if (value === null || value === undefined) {
      return value;
    }
    return projectValue(ctx, schemaNode["wrapped"], value, segments);
  }
  if (UNION_TYPES.has(nodeType)) {
    return projectValue(
      ctx,
      selectUnionOption(schemaNode, value),
      value,
      segments,
    );
  }
  if (OBJECT_TYPES.has(nodeType)) {
    const entries = schemaNode["entries"];
    if (!isRecord(entries)) {
      panic("object schema node has no entries record");
    }
    if (!isRecord(value)) {
      panic("object projection schema admitted a non-object value");
    }
    const projectedEntries: [string, unknown][] = [];
    for (const [key, child] of Object.entries(value)) {
      const childSchema =
        entries[key] ??
        panic("strict parse admitted a key its schema does not declare");
      const projected = projectField({
        container: value,
        ctx,
        key,
        node: childSchema,
        segments,
        value: child,
      });
      if (projected !== OMITTED) {
        projectedEntries.push([key, projected]);
      }
    }
    return Object.fromEntries(projectedEntries);
  }
  if (nodeType === "array") {
    panic("the ref path grammar cannot address nested arrays");
  }
  if (nodeType === "unknown") {
    return panic(
      "unknown chat projection fields must use strippedField or unenumeratedJson",
    );
  }
  // A scalar leaf (string/number/boolean/literal/picklist/null): ordinary
  // data. A UUID inside a string here is undeclared: masked and reported.
  return maskUuidLeaf(ctx, value, segments);
};

/** Where a projection ran, for the defect telemetry context. */
type ProjectionTelemetrySource = Exclude<ToolOutputDegradeSource, "mcp">;

export type ProjectForChatOptions<TPayload> = {
  schema: ChatProjectionSchema;
  payload: TPayload;
  refRegistry: ChatRefRegistry;
  dehydration: DehydratedInput;
  /** Telemetry context only; never part of the transform. */
  source: ProjectionTelemetrySource;
  toolName: string;
  /**
   * Told of each document and matter the output names by a ref it hydrates.
   * The request's own input entity, reused on output, is not repeated.
   */
  onRefTarget?: ((target: ChatReadTarget) => void) | undefined;
};

/**
 * The single output-side transform for a projected tool payload:
 *
 * 1. Strict-parse against the projection schema. An unknown key anywhere in
 *    the declared object tree — a field nobody classified — is stripped and
 *    reported as a defect (paths, never values); a missing or invalid
 *    declared field fails closed as a `server-defect`, with the issue
 *    dot-paths (never values) to telemetry.
 * 2. One walk over the parsed value, guided by the schema annotations:
 *    `strippedField` leaves are omitted, `chatRef`/`chatEntityRef` leaves are
 *    hydrated into chat refs (entity workspaces resolved per their declared
 *    `EntityWorkspaceSource`, always against the raw parsed snapshot),
 *    `passthroughId` leaves pass through, stella's own links inside
 *    `textWithRefs` leaves become refs, and ids left inside them, `contentText`
 *    leaves and `unenumeratedJson` strings are masked.
 * 3. The terminal invariant, enforced in the same walk: no UUID survives at
 *    any position a `passthroughId` annotation does not license. The schema
 *    annotations are documentation the type system cannot fully enforce (a
 *    wrong workspace source silently skips hydration), so every forwarded
 *    string is checked rather than trusting the static mapping alone. A
 *    surviving UUID is masked inside a data string and drops a ref leaf;
 *    either is reported as a defect, its path (never its value) to
 *    telemetry.
 */
export const projectForChat = <TPayload>({
  schema,
  payload,
  refRegistry,
  dehydration,
  source,
  toolName,
  onRefTarget,
}: ProjectForChatOptions<TPayload>): Result<unknown, ChatToolError> => {
  const parsed = strictParseProjection({ payload, schema });
  if (Result.isError(parsed)) {
    const error = new ChatToolError({
      kind: "server-defect",
      message: PROJECTION_SCHEMA_FAILURE_MESSAGE,
    });
    captureError(
      error,
      handlerErrorContext(
        `chat.projection.${source}.${toolName}.validateSchema`,
        {
          paths: parsed.error.issuePaths.join(", "),
          source,
          toolName,
        },
      ),
    );
    return Result.err(error);
  }

  const { output, undeclaredPaths } = parsed.value;
  if (undeclaredPaths.length > 0) {
    reportToolOutputDegrade({
      defect: "undeclared_fields",
      paths: undeclaredPaths,
      source,
      toolName,
    });
  }

  const ctx: ProjectWalkContext = {
    dehydration,
    onRefTarget,
    raw: output,
    refRegistry,
    uuidViolations: [],
  };
  const projected = projectValue(ctx, schema, output, []);

  if (ctx.uuidViolations.length > 0) {
    reportToolOutputDegrade({
      defect: "unmapped_id",
      paths: [...new Set(ctx.uuidViolations)],
      source,
      toolName,
    });
  }

  return Result.ok(projected);
};

// --- Model-facing shape rendering ---------------------------------------------------

/**
 * Objects nested deeper than this render as `{…}`; unions below the top level
 * render as `…`. Keeps the `Returns:` line in a tool description terse enough
 * for the provider-visible catalog while still naming the keys the model
 * actually iterates over.
 */
const MAX_RENDERED_OBJECT_DEPTH = 2;

const COLLAPSED_OBJECT = "{…}";
const COLLAPSED_VALUE = "…";

type RenderedField = { key: string; optional: boolean; shape: string };

/**
 * Render one field's value shape; empty string means "bare key" (a scalar or
 * an id/ref leaf whose type adds nothing), `undefined` means the field is
 * stripped from the projection and must not be shown at all.
 */
const renderFieldShape = (
  value: unknown,
  depth: number,
  optional: boolean,
): RenderedFieldShape => {
  const node = asSchemaNode(value);
  const annotation = readAnnotation(node);
  if (annotation !== undefined) {
    return annotation.role === "strip"
      ? { render: false }
      : { render: true, optional, shape: "" };
  }
  const nodeType = node["type"];
  if (typeof nodeType === "string" && WRAPPER_TYPES.has(nodeType)) {
    return renderFieldShape(
      node["wrapped"],
      depth,
      optional || nodeType === "optional" || nodeType === "exact_optional",
    );
  }
  if (nodeType === "array") {
    const item = renderFieldShape(node["item"], depth, false);
    const itemShape = item.render && item.shape !== "" ? item.shape : "";
    return { render: true, optional, shape: `${itemShape}[]` };
  }
  if (typeof nodeType === "string" && UNION_TYPES.has(nodeType)) {
    return { render: true, optional, shape: COLLAPSED_VALUE };
  }
  if (typeof nodeType === "string" && OBJECT_TYPES.has(nodeType)) {
    return {
      render: true,
      optional,
      shape: renderObjectShape(node, depth + 1),
    };
  }
  return { render: true, optional, shape: "" };
};

type RenderedFieldShape =
  { render: false } | { render: true; optional: boolean; shape: string };

const renderObjectShape = (
  node: Record<string, unknown>,
  depth: number,
): string => {
  if (depth > MAX_RENDERED_OBJECT_DEPTH) {
    return COLLAPSED_OBJECT;
  }
  const entries = node["entries"];
  if (!isRecord(entries)) {
    panic("object schema node has no entries record");
  }
  const fields: RenderedField[] = [];
  for (const [key, child] of Object.entries(entries)) {
    // What a full read adds to a listed record is the answer the read is
    // made for, so it is rendered as a top-level answer is: collapsed at the
    // record's depth, the model would not see the keys it then reads.
    const rendered = renderFieldShape(
      child,
      key === MCP_LIST_ITEM_DETAIL ? 0 : depth,
      false,
    );
    if (rendered.render) {
      fields.push({ key, optional: rendered.optional, shape: rendered.shape });
    }
  }
  const body = fields
    .map(({ key, optional, shape }) => {
      const name = optional ? `${key}?` : key;
      return shape === "" ? name : `${name}: ${shape}`;
    })
    .join(", ");
  return `{ ${body} }`;
};

const renderTopLevel = (value: unknown): string => {
  const node = asSchemaNode(value);
  const nodeType = node["type"];
  if (typeof nodeType === "string" && WRAPPER_TYPES.has(nodeType)) {
    return renderTopLevel(node["wrapped"]);
  }
  if (typeof nodeType === "string" && UNION_TYPES.has(nodeType)) {
    const options = node["options"];
    if (!Array.isArray(options)) {
      panic("union schema node has no options array");
    }
    return options.map((option) => renderTopLevel(option)).join(" | ");
  }
  if (typeof nodeType === "string" && OBJECT_TYPES.has(nodeType)) {
    return renderObjectShape(node, 1);
  }
  return COLLAPSED_VALUE;
};

const renderedShapeCache = new WeakMap<ChatProjectionSchema, string>();

/**
 * A terse TS-ish `Returns:` shape for a converted tool's description, derived
 * from the same projection schema that gates its payload — so the shape the
 * model plans against and the shape the runtime enforces cannot drift.
 * Stripped fields are omitted (they never reach the model); depth-capped so
 * the provider-visible catalog stays short. Memoized per schema.
 */
export const renderProjectionShape = (schema: ChatProjectionSchema): string => {
  const cached = renderedShapeCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const rendered = renderTopLevel(schema);
  renderedShapeCache.set(schema, rendered);
  return rendered;
};
