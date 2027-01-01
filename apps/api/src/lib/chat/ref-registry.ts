import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  type ChatSourceCitationTarget,
  isSafeIdValue,
  parseCanonicalChatSourceCitationHref,
  replaceCanonicalChatResourceHrefs,
  replaceCanonicalChatSourceCitationHrefs,
  replaceChatCellCitationHrefs,
  RESOURCE_TYPE,
  resourceRef,
  toChatCellCitationHref,
  toChatResourceHref,
  toChatSourceCitationHref,
} from "@stll/api-contract";
import {
  CHAT_REF_TOKEN_PREFIX,
  type ChatRefTokenKind,
} from "@stll/api-contract/chat-ref-token";
import { classifyFailure } from "@stll/errors";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CHAT_REF_INPUT_STATE,
  CHAT_SOURCE_REF_PREFIX,
  type ChatRefBinding,
  type ChatRefInputState,
} from "@/api/lib/chat/ref-token";
import { ChatToolError, TelemetryError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import {
  brandPersistedContactId,
  brandPersistedEntityId,
  brandPersistedPropertyId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

export const CHAT_ENTITY_REF_PREFIX = "#stella-entity-ref=";
export const CHAT_WORKSPACE_REF_PREFIX = "#stella-workspace-ref=";
export const CHAT_SOURCE_CITATION_REF_PREFIX = "#stella-source-ref=";
/** `<entity ref>:<property ref>`: one tabular-review cell. */
export const CHAT_CELL_CITATION_REF_PREFIX = "#stella-cell-ref=";
/**
 * Replacement href for a ref the model cited but this turn never minted — a
 * fabricated or mangled citation. The web renderer shows the link label as
 * plain text for this href, so an invented document can never render as a
 * real-looking clickable pill; the old behavior (pass the unknown ref
 * through verbatim) did exactly that via the client's fallback-workspace
 * chip. Kept href-shaped so the rewrite stays safe across streaming chunk
 * boundaries, where the link label may already have been flushed.
 */
export const CHAT_UNRESOLVED_REF_HREF = "#stella-unresolved-ref";
const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/gu;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const escapeRegex = (value: string) =>
  value.replaceAll(REGEX_SPECIAL_CHARS, "\\$&");

const createRefLinkRegex = (prefix: string) =>
  new RegExp(`${escapeRegex(prefix)}([^\\s)]+)`, "gu");

const ENTITY_REF_LINK_REGEX = createRefLinkRegex(CHAT_ENTITY_REF_PREFIX);
const WORKSPACE_REF_LINK_REGEX = createRefLinkRegex(CHAT_WORKSPACE_REF_PREFIX);
const SOURCE_CITATION_REF_LINK_REGEX = createRefLinkRegex(
  CHAT_SOURCE_CITATION_REF_PREFIX,
);
const CELL_CITATION_REF_LINK_REGEX = createRefLinkRegex(
  CHAT_CELL_CITATION_REF_PREFIX,
);

const STELLA_REF_MARKER = "#stella-";

/** Where a tail that may still grow into `#stella-` begins (`#st`, `#stella`). */
const partialMarkerTailStart = (text: string): number => {
  for (
    let length = Math.min(STELLA_REF_MARKER.length - 1, text.length);
    length > 0;
    length -= 1
  ) {
    if (STELLA_REF_MARKER.startsWith(text.slice(-length))) {
      return text.length - length;
    }
  }
  return text.length;
};

/**
 * An href followed only by spacing, or by a link title the closing paren has
 * not ended yet (`"…`, `"…"`): the title may be the passage a document link
 * quotes, which the stamp reads whole with its paren
 * (`document-passage-citations.ts`).
 */
const OPEN_LINK_TITLE = /^[^\s)]*[ \t]+(?:"[^"\n]{0,2000}(?:"[ \t]*)?)?$/u;

/**
 * Prefix of a growing assistant text whose `#stella-` refs are complete:
 * anything after it may still grow (`mat_1` -> `mat_12`, an anchor missing its
 * `)`, an open link title, or a partial `#stella-` marker) and is left as it
 * is until more text arrives or the turn ends.
 */
export const getCompleteRefTextPrefixLength = (text: string): number => {
  const markerIndex = text.lastIndexOf(STELLA_REF_MARKER);
  if (markerIndex === -1) {
    return partialMarkerTailStart(text);
  }

  const markerSuffix = text.slice(markerIndex);
  return /[\s)]/u.test(markerSuffix) && !OPEN_LINK_TITLE.test(markerSuffix)
    ? partialMarkerTailStart(text)
    : markerIndex;
};

/**
 * Text whose chat refs are durable: every ref this thread's registry bound is
 * a canonical link to its target, and every other ref-shaped token is
 * neutral text. Only a registry makes it (`toDurableRefText`), so a store
 * that outlives the thread (memory) cannot take a raw ref by accident.
 */
const durableRefTextSchema = v.pipe(v.string(), v.brand("ChatDurableRefText"));

export type ChatDurableRefText = v.InferOutput<typeof durableRefTextSchema>;

/** How a durable text shows a ref that names nothing it can keep. */
export const CHAT_UNAVAILABLE_REF_TEXT = "(unavailable reference)";

/** The label a bare ref gets once it becomes a link to its target. */
const DURABLE_REF_LABEL = {
  entity: "document",
  matter: "matter",
  source: "source",
} as const;

// Shape of a ref this registry mints: `<prefix>_<counter>`.
const MINTED_REF_SHAPE = /^[a-z]+_[0-9]+$/u;

const MINTED_REF_PREFIXES = [
  ...Object.values(CHAT_REF_TOKEN_PREFIX),
  CHAT_SOURCE_REF_PREFIX,
];
// Every minted ref wherever it sits in serialized parts. `_` is a word
// character, so `\b` keeps `ent_1` from matching inside `xent_1` or `ent_12`.
const MINTED_REF_TOKEN_REGEX = new RegExp(
  `\\b(?:${MINTED_REF_PREFIXES.join("|")})_[1-9][0-9]*\\b`,
  "gu",
);

/**
 * Telemetry description of a ref the registry never minted. Such a ref is
 * model-authored text captured by the link regex, not a token this turn
 * produced, so only its shape travels: a short digest correlates repeats of
 * the same ref without carrying its content.
 */
const describeUnresolvedRef = (ref: string) => ({
  refDigest: hashSha256Hex(ref).slice(0, 8),
  refLength: String(ref.length),
  refMatchesMintedShape: String(MINTED_REF_SHAPE.test(ref)),
});

/**
 * Each ref failure is a different defect: an unminted ref is a model mistake,
 * while a conflicted or malformed binding is corrupt stored history that can
 * point at the wrong document. The code is the error identity, so each
 * outcome groups into its own issue.
 */
const REF_TELEMETRY_OUTCOME = {
  unminted: {
    code: "chat_ref_unminted",
    message: "Assistant text cited a chat ref this turn never minted",
  },
  conflict: {
    code: "chat_ref_conflict",
    message: "Stored chat history bound one ref to two targets",
  },
  malformed: {
    code: "chat_ref_malformed",
    message: "Stored chat ref binding has a malformed ref",
  },
} as const satisfies Record<
  "unminted" | Exclude<RestoreRefOutcome, "restored">,
  { code: string; message: string }
>;

const reportRefTelemetry = ({
  kind,
  fingerprintKey,
  scope,
  outcome,
  ref,
}: {
  fingerprintKey: `chat.${string}`;
  scope: Parameters<typeof captureError>[1]["scope"];
  kind: string;
  outcome: keyof typeof REF_TELEMETRY_OUTCOME;
  ref: string;
}) => {
  const error = new TelemetryError(REF_TELEMETRY_OUTCOME[outcome]);
  const description = describeUnresolvedRef(ref);
  if (outcome === "unminted") {
    classifyFailure(error, "model_output_invalid");
    logger.warn("chat-ref-registry.unresolved", {
      kind,
      outcome,
      ...description,
    });
  }
  captureError(error, {
    fingerprintKey,
    scope,
    context: {
      source: "chat-ref-registry",
      kind,
      ...description,
    },
  });
};

const escapeMarkdownLinkLabel = (label: string) =>
  label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");

const createEntityRefKey = ({ entityId, workspaceId }: EntityTarget) =>
  JSON.stringify([workspaceId, entityId]);

const createSourceCitationRefKey = (target: ChatSourceCitationTarget) => {
  switch (target.type) {
    case "docx-folio":
      return JSON.stringify([
        target.type,
        target.workspaceId,
        target.entityId,
        target.entityVersionId,
        target.fieldId,
        target.blockId,
        target.text,
      ]);
    case "pdf-bates":
      return JSON.stringify([
        target.type,
        target.workspaceId,
        target.entityId,
        target.entityVersionId,
        target.fieldId,
        target.pageNumber,
        target.bates,
      ]);
    case "pdf-passage":
      return JSON.stringify([
        target.type,
        target.workspaceId,
        target.entityId,
        target.entityVersionId,
        target.fieldId,
        target.text,
      ]);
    case "document-version":
      return JSON.stringify([
        target.type,
        target.workspaceId,
        target.entityId,
        target.entityVersionId,
        target.fieldId,
        target.mimeType,
      ]);
    default:
      target satisfies never;
      return panic(`Unhandled target: ${String(target)}`);
  }
};

const toWorkspaceResource = (workspaceId: SafeId<"workspace">) =>
  resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: workspaceId });

const toEntityResourceTarget = ({ entityId, workspaceId }: EntityTarget) => ({
  type: RESOURCE_TYPE.ENTITY,
  resource: resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
  location: {
    type: "workspace" as const,
    workspace: toWorkspaceResource(workspaceId),
  },
});

export type EntityTarget = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
};

type RefState<TTarget> = {
  counter: number;
  prefix: string;
  refToKey: Map<string, string>;
  refToTarget: Map<string, TTarget>;
  targetToRef: Map<string, string>;
  /**
   * Restored refs that stored history bound to two different targets. They
   * resolve to nothing, and no mint reuses them: failing loudly beats
   * reading the wrong document.
   */
  conflicted: Set<string>;
  /** Refs minted by a read path, as opposed to only offered to the model. */
  observed: Set<string>;
  /** Refs a read path minted, or a call used, since the turn's reads began. */
  read: Set<string>;
  /**
   * Refs the model has been shown: offered, read, or restored from history.
   * Only these are bound when the model writes them.
   */
  shown: Set<string>;
};

type ResolveRefsResult<TTarget> = Result<TTarget[], ChatToolError>;

const createRefState = <TTarget>(prefix: string): RefState<TTarget> => ({
  counter: 0,
  prefix,
  refToKey: new Map(),
  refToTarget: new Map(),
  targetToRef: new Map(),
  conflicted: new Set(),
  observed: new Set(),
  read: new Set(),
  shown: new Set(),
});

const REF_MINT_PURPOSE = {
  /** The id came from data a tool, prompt, or message put in front of the model. */
  observe: "observe",
  /** The id is only offered as a choice (a tool schema enum), not read. */
  offer: "offer",
  /** The id only widens what the turn read, and is not shown by this ref. */
  register: "register",
} as const;

type RefMintPurpose = (typeof REF_MINT_PURPOSE)[keyof typeof REF_MINT_PURPOSE];

/** A tenant item a tool call named or showed the model: a document or a matter. */
export type ChatReadTarget =
  | { kind: "entity"; target: EntityTarget }
  | { kind: "matter"; workspaceId: SafeId<"workspace"> };

const markRead = <TTarget>(state: RefState<TTarget>, ref: string) => {
  state.observed.add(ref);
  state.read.add(ref);
};

/** What a call's ref names. A call that uses a ref reads what it names. */
const readRef = <TTarget>(
  state: RefState<TTarget>,
  ref: string,
): TTarget | undefined => {
  const target = state.refToTarget.get(ref);
  if (target !== undefined) {
    markRead(state, ref);
  }
  return target;
};

const getOrCreateRef = <TTarget>({
  key,
  purpose = REF_MINT_PURPOSE.observe,
  state,
  target,
}: {
  key: string;
  purpose?: RefMintPurpose;
  state: RefState<TTarget>;
  target: TTarget;
}) => {
  let ref = state.targetToRef.get(key);
  if (ref === undefined) {
    state.counter += 1;
    ref = `${state.prefix}_${state.counter}`;
    state.refToKey.set(ref, key);
    state.targetToRef.set(key, ref);
    state.refToTarget.set(ref, target);
  }
  if (purpose !== REF_MINT_PURPOSE.offer) {
    markRead(state, ref);
  }
  if (purpose !== REF_MINT_PURPOSE.register) {
    state.shown.add(ref);
  }
  return ref;
};

const parseRefCounter = (prefix: string, ref: string) => {
  const prefixLength = prefix.length;
  if (
    ref.length <= prefixLength + 1 ||
    !ref.startsWith(prefix) ||
    ref.codePointAt(prefixLength) !== 95
  ) {
    return null;
  }
  const firstDigit = ref.codePointAt(prefixLength + 1);
  if (firstDigit === undefined || firstDigit < 49 || firstDigit > 57) {
    return null;
  }
  let value = firstDigit - 48;
  for (let i = prefixLength + 2; i < ref.length; i += 1) {
    const code = ref.codePointAt(i);
    if (code === undefined || code < 48 || code > 57) {
      return null;
    }
    value = value * 10 + (code - 48);
  }
  return value;
};

type RestoreRefOutcome = "restored" | "conflict" | "malformed";

/**
 * Re-bind a ref stored history already showed the model. The counter moves
 * past it so a new mint never reuses the spelling for another target.
 */
const restoreRef = <TTarget>({
  key,
  ref,
  state,
  target,
}: {
  key: string;
  ref: string;
  state: RefState<TTarget>;
  target: TTarget;
}): RestoreRefOutcome => {
  const counter = parseRefCounter(state.prefix, ref);
  if (counter === null) {
    return "malformed";
  }
  state.counter = Math.max(state.counter, counter);
  if (state.conflicted.has(ref)) {
    return "conflict";
  }
  const boundKey = state.refToKey.get(ref);
  if (boundKey !== undefined && boundKey !== key) {
    state.conflicted.add(ref);
    state.refToKey.delete(ref);
    state.refToTarget.delete(ref);
    for (const conflictingKey of [boundKey, key]) {
      if (state.targetToRef.get(conflictingKey) === ref) {
        state.targetToRef.delete(conflictingKey);
      }
    }
    return "conflict";
  }
  state.refToKey.set(ref, key);
  state.refToTarget.set(ref, target);
  state.shown.add(ref);
  if (!state.targetToRef.has(key)) {
    state.targetToRef.set(key, ref);
  }
  return "restored";
};

const resolveRefs = <TTarget>({
  kind,
  refs,
  state,
}: {
  kind: string;
  refs: string[];
  state: RefState<TTarget>;
}): ResolveRefsResult<TTarget> => {
  const targets: TTarget[] = [];

  for (const ref of refs) {
    const target = readRef(state, ref);
    if (target === undefined) {
      return Result.err(
        new ChatToolError({
          kind: "invalid-input",
          message: `Unknown ${kind} ref "${ref}". Use a ${state.prefix}_N ref returned by stella tools.`,
        }),
      );
    }

    targets.push(target);
  }

  return Result.ok(targets);
};

const replaceRefLinks = ({
  regex,
  resolve,
  text,
}: {
  regex: RegExp;
  resolve: (ref: string) => string | null;
  text: string;
}) => text.replaceAll(regex, (href, ref: string) => resolve(ref) ?? href);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

const isPersistedIdForInput = (
  value: unknown,
  inputState: ChatRefInputState,
): value is string => {
  if (typeof value !== "string" || !isSafeIdValue(value)) {
    return false;
  }

  switch (inputState) {
    case CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_IDS_V1:
    case CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_REFS_V2:
      return true;
    case CHAT_REF_INPUT_STATE.LEGACY_UUID_IDS:
      return UUID_REGEX.test(value);
    default:
      inputState satisfies never;
      return panic(`Unhandled input state: ${String(inputState)}`);
  }
};

/**
 * The four tenant-content id kinds this registry mediates. Every other id a
 * registry handler emits (user, task-link, invoice, time-entry, template,
 * clause, playbook, audit-log, usage-plan, or public case-law/BOE corpus id) is
 * a handle the model may pass back verbatim, not a tenant-content reference, so
 * it stays outside this set. `projection-schema.ts` re-exports this as
 * `RegistryRefKind`; the vocabulary lives here because the registry is the
 * lowest module that has to know all four.
 */
export type ChatRefKind = ChatRefTokenKind;

/**
 * One id to turn back into a chat ref. `workspaceId` applies only to
 * `kind: "entity"`, whose ref key is the (workspace, entity) pair; when it is
 * absent or empty the registry falls back to the unique ref it already
 * minted for that entity id this turn, and otherwise leaves the value alone.
 */
type HydrateRefIdProps = {
  inputState: ChatRefInputState;
  kind: ChatRefKind;
  value: unknown;
  workspaceId?: unknown;
};

type ResolveRefIdProps = {
  kind: ChatRefKind;
  value: unknown;
};

/** The parts of a message that may hold refs the model was shown. */
export type ChatRefsWritten = {
  /** Model-written parts and tool inputs, and server tool outputs. */
  values: readonly unknown[];
};

export type ChatRefRegistry = {
  /**
   * Deduped union of every workspace id this registry holds a matter or
   * entity ref for, whether observed or only offered. Memory provenance uses
   * this deliberately broad set.
   */
  getRegisteredWorkspaceIds: () => SafeId<"workspace">[];
  /**
   * Workspace ids of every matter or entity ref this registry minted for a
   * read path or resolved for a call: prompt context, message history, tool
   * input and tool output. Refs that were only offered (`offerMatterRef`) are
   * excluded until one of those uses them too.
   */
  getObservedWorkspaceIds: () => SafeId<"workspace">[];
  /**
   * Counts matters as read whose content the model gets with no ref to it:
   * memories, in the prompt or in a tool's answer.
   */
  readMatters: (workspaceIds: readonly SafeId<"workspace">[]) => void;
  /** The run's reads are counted from here: see `getReadWorkspaceIds`. */
  startReads: () => void;
  /**
   * The observed ids since `startReads`, including the ones observed before it
   * that were read again. Thread data scope is derived from this set.
   */
  getReadWorkspaceIds: () => SafeId<"workspace">[];
  /**
   * The ref for a matter the model may choose (a tool-schema enum value, a
   * matter pinned to the chat).
   * Offering is not reading, so it does not add to the observed set.
   */
  offerMatterRef: (workspaceId: SafeId<"workspace">) => string;
  hydrateAssistantTextRefs: (text: string) => string;
  hydrateUserTextRefs: (
    text: string,
    defaultWorkspaceId: SafeId<"workspace"> | null,
  ) => string;
  hydrateAssistantValueRefs: (value: unknown) => unknown;
  /**
   * Mint (or reuse) this turn's ref for one already-resolved id, chosen by
   * kind rather than by key name. Tool input and output kinds come from the
   * registry adapter's declared path policies. Empty and non-string values
   * are returned unchanged.
   */
  hydrateRefId: (props: HydrateRefIdProps) => unknown;
  /**
   * Bindings for every ref the model was shown (offered, read, or restored)
   * that appears as a whole token anywhere in `written`. A token the model
   * was never shown is not bound, whatever this registry holds. Persisted
   * with the message so a later request of the thread resolves each ref to
   * the same target.
   */
  collectRefBindings: (written: ChatRefsWritten) => ChatRefBinding[];
  /**
   * Bindings for every ref the model was shown, written yet or not. A run
   * that goes on in another task may still write any of them there.
   */
  getShownRefBindings: () => ChatRefBinding[];
  /** Resolve one declared model-facing ref without guessing from its text. */
  resolveRefId: (props: ResolveRefIdProps) => unknown;
  resolveAssistantTextRefs: (text: string) => string;
  resolveAssistantValueRefs: (value: unknown) => unknown;
  resolveContactRefs: (
    refs: string[],
  ) => Result<SafeId<"contact">[], ChatToolError>;
  resolveEntityRefs: (
    refs: string[],
  ) => Result<SafeId<"entity">[], ChatToolError>;
  /**
   * Like `resolveEntityRefs`, but keeps each ref's owning workspace id
   * alongside its entity id. Callers that need to mint a ref for a
   * *different* entity known to share the resolved ref's workspace (e.g. a
   * task's linked entities) use this instead of discarding the workspace id.
   */
  resolveEntityRefTargets: (
    refs: string[],
  ) => Result<EntityTarget[], ChatToolError>;
  resolveMatterRefs: (
    refs: string[],
  ) => Result<SafeId<"workspace">[], ChatToolError>;
  resolveParentRef: (
    ref: string | undefined,
  ) => Result<SafeId<"entity"> | undefined, ChatToolError>;
  resolvePropertyRefs: (
    refs: string[],
  ) => Result<SafeId<"property">[], ChatToolError>;
  toContactRef: (contactId: SafeId<"contact">) => string;
  toEntityMention: (props: EntityTarget & { label: string }) => string;
  toEntityRef: (target: EntityTarget) => string;
  toMatterMention: (props: {
    label: string;
    workspaceId: SafeId<"workspace">;
  }) => string;
  toMatterRef: (workspaceId: SafeId<"workspace">) => string;
  toPropertyRef: (propertyId: SafeId<"property">) => string;
  toSourceCitationHref: (target: ChatSourceCitationTarget) => string;
  /**
   * `text` with durable refs, for a store that outlives this thread: ref
   * links and bare refs become canonical links to their targets; a contact
   * or property ref, which has no canonical link, and a ref this registry
   * cannot resolve become neutral text.
   */
  toDurableRefText: (text: string) => ChatDurableRefText;
  /** What `ref` names in this registry, or null. */
  bindingOf: (ref: string) => ChatRefBinding | null;
  /** This registry's ref for what `binding` names (minted if new). */
  refFor: (binding: ChatRefBinding) => string;
};

/**
 * `text` from another thread, whose chat refs `from` resolves, with each ref
 * spelled as `to` names the same target; a ref `from` cannot resolve becomes
 * neutral text rather than a spelling that means something else here.
 */
export const rebindChatRefTokens = ({
  from,
  text,
  to,
}: {
  from: ChatRefRegistry;
  text: string;
  to: ChatRefRegistry;
}): string =>
  text.replaceAll(MINTED_REF_TOKEN_REGEX, (ref) => {
    const binding = from.bindingOf(ref);
    return binding === null ? CHAT_UNAVAILABLE_REF_TEXT : to.refFor(binding);
  });

/**
 * `value` with `rebindChatRefTokens` applied to every string it holds, for
 * structured content (a stored transcript's message parts) written under
 * another registry. Only plain records and arrays are walked.
 */
export const rebindChatRefTokensInValue = ({
  from,
  to,
  value,
}: {
  from: ChatRefRegistry;
  to: ChatRefRegistry;
  value: unknown;
}): unknown => {
  if (typeof value === "string") {
    return rebindChatRefTokens({ from, text: value, to });
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      rebindChatRefTokensInValue({ from, to, value: item }),
    );
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      rebindChatRefTokensInValue({ from, to, value: child }),
    ]),
  );
};

/** `text` with every chat ref token neutral, for text whose thread's refs
 *  are not read. */
export const neutralizeChatRefTokens = (text: string): string =>
  text.replaceAll(MINTED_REF_TOKEN_REGEX, () => CHAT_UNAVAILABLE_REF_TEXT);

/** Every whole chat ref token in `text`. */
export const findChatRefTokens = (text: string): string[] => [
  ...new Set(Array.from(text.matchAll(MINTED_REF_TOKEN_REGEX), ([ref]) => ref)),
];

/**
 * `restoredBindings` are the refs the thread's stored history showed the
 * model. They are bound before anything can mint, so every one keeps its
 * target and new mints continue past them. `retiredRefs` are spellings that
 * history showed without a known target: they resolve to nothing, and new
 * mints continue past them too.
 */
export const createChatRefRegistry = (
  restoredBindings: readonly ChatRefBinding[] = [],
  retiredRefs: readonly string[] = [],
): ChatRefRegistry => {
  const contactState = createRefState<SafeId<"contact">>(
    CHAT_REF_TOKEN_PREFIX.contact,
  );
  const matterState = createRefState<SafeId<"workspace">>(
    CHAT_REF_TOKEN_PREFIX.matter,
  );
  const propertyState = createRefState<SafeId<"property">>(
    CHAT_REF_TOKEN_PREFIX.property,
  );
  const entityState = createRefState<EntityTarget>(
    CHAT_REF_TOKEN_PREFIX.entity,
  );
  const sourceCitationState = createRefState<ChatSourceCitationTarget>(
    CHAT_SOURCE_REF_PREFIX,
  );

  const toMatterRef = (workspaceId: SafeId<"workspace">) =>
    getOrCreateRef({
      key: workspaceId,
      state: matterState,
      target: workspaceId,
    });

  const toPropertyRef = (propertyId: SafeId<"property">) =>
    getOrCreateRef({
      key: propertyId,
      state: propertyState,
      target: propertyId,
    });

  const toContactRef = (contactId: SafeId<"contact">) =>
    getOrCreateRef({
      key: contactId,
      state: contactState,
      target: contactId,
    });

  const toEntityRef = ({ entityId, workspaceId }: EntityTarget) =>
    getOrCreateRef({
      key: createEntityRefKey({ entityId, workspaceId }),
      state: entityState,
      target: {
        entityId,
        workspaceId,
      },
    });

  const toSourceCitationRef = (target: ChatSourceCitationTarget) => {
    // Source citations necessarily disclose content from their owning matter.
    // Register the entity as well so thread-scope persistence cannot omit that
    // workspace when the final answer contains only passage citations.
    getOrCreateRef({
      key: createEntityRefKey(target),
      purpose: REF_MINT_PURPOSE.register,
      state: entityState,
      target: { entityId: target.entityId, workspaceId: target.workspaceId },
    });
    return getOrCreateRef({
      key: createSourceCitationRefKey(target),
      state: sourceCitationState,
      target,
    });
  };

  const toSourceCitationRefHref = (target: ChatSourceCitationTarget) =>
    `${CHAT_SOURCE_CITATION_REF_PREFIX}${toSourceCitationRef(target)}`;

  const reportUnknownAssistantRef = (
    kind: "source-citation" | "cell-citation" | "matter" | "entity",
    ref: string,
  ) => {
    reportRefTelemetry({
      scope: {
        type: "handler",
        handlerId: `chat.resolveAssistantTextRefs.${kind}`,
      },
      fingerprintKey: `chat.resolveAssistantTextRefs.${kind}`,
      kind,
      outcome: "unminted",
      ref,
    });
  };

  const resolveAssistantTextRefs = (text: string) => {
    // Only opaque refs minted by this registry are trusted on live model
    // output. Reject any canonical locator the model wrote directly before
    // resolving legitimate refs into canonical persisted links.
    const withoutDirectSourceCitations =
      replaceCanonicalChatSourceCitationHrefs(
        text,
        () => CHAT_UNRESOLVED_REF_HREF,
      );
    const withSourceCitationRefs = replaceRefLinks({
      regex: SOURCE_CITATION_REF_LINK_REGEX,
      resolve: (ref) => {
        const target = sourceCitationState.refToTarget.get(ref);
        if (!target) {
          reportUnknownAssistantRef("source-citation", ref);
          return CHAT_UNRESOLVED_REF_HREF;
        }
        return toChatSourceCitationHref(target);
      },
      text: withoutDirectSourceCitations,
    });

    const withCellCitationRefs = replaceRefLinks({
      regex: CELL_CITATION_REF_LINK_REGEX,
      resolve: (ref) => {
        const [entityRef = "", propertyRef = ""] = ref.split(":");
        const entity = entityState.refToTarget.get(entityRef);
        const propertyId = propertyState.refToTarget.get(propertyRef);
        if (!entity || !propertyId || !entityState.shown.has(entityRef)) {
          reportUnknownAssistantRef("cell-citation", ref);
          return CHAT_UNRESOLVED_REF_HREF;
        }
        return toChatCellCitationHref({ ...entity, propertyId });
      },
      text: replaceChatCellCitationHrefs(
        withSourceCitationRefs,
        () => CHAT_UNRESOLVED_REF_HREF,
      ),
    });

    const withWorkspaceRefs = replaceRefLinks({
      regex: WORKSPACE_REF_LINK_REGEX,
      resolve: (ref) => {
        const workspaceId = matterState.refToTarget.get(ref);
        if (!workspaceId) {
          reportUnknownAssistantRef("matter", ref);
          return CHAT_UNRESOLVED_REF_HREF;
        }
        return toChatResourceHref({
          type: RESOURCE_TYPE.WORKSPACE,
          resource: toWorkspaceResource(workspaceId),
        });
      },
      text: withCellCitationRefs,
    });

    return replaceRefLinks({
      regex: ENTITY_REF_LINK_REGEX,
      resolve: (ref) => {
        const target = entityState.refToTarget.get(ref);
        if (!target) {
          reportUnknownAssistantRef("entity", ref);
          return CHAT_UNRESOLVED_REF_HREF;
        }
        return toChatResourceHref(toEntityResourceTarget(target));
      },
      text: withWorkspaceRefs,
    });
  };

  const hydrateAssistantTextRefs = (text: string) => {
    const withCitationRefs = replaceChatCellCitationHrefs(
      replaceCanonicalChatSourceCitationHrefs(text, toSourceCitationRefHref),
      (cell) =>
        `${CHAT_CELL_CITATION_REF_PREFIX}${toEntityRef(cell)}:${toPropertyRef(cell.propertyId)}`,
    );
    return replaceCanonicalChatResourceHrefs(
      withCitationRefs,
      ({ href, target }) => {
        switch (target.type) {
          case RESOURCE_TYPE.WORKSPACE:
            return `${CHAT_WORKSPACE_REF_PREFIX}${toMatterRef(
              brandPersistedWorkspaceId(target.resource.id),
            )}`;
          case RESOURCE_TYPE.ENTITY:
            if (target.location.type !== "workspace") {
              return href;
            }
            return `${CHAT_ENTITY_REF_PREFIX}${toEntityRef({
              entityId: brandPersistedEntityId(target.resource.id),
              workspaceId: brandPersistedWorkspaceId(
                target.location.workspace.id,
              ),
            })}`;
          case RESOURCE_TYPE.CASE_LAW_DECISION:
          case RESOURCE_TYPE.USER:
            return href;
          default:
            target satisfies never;
            return panic(`Unhandled target: ${String(target)}`);
        }
      },
    );
  };

  const hydrateUserTextRefs = (
    text: string,
    defaultWorkspaceId: SafeId<"workspace"> | null,
  ) => {
    // A user may paste a durable source href, but only normalized review
    // output may mint a model-facing source ref. Strip the locator's raw ids
    // while preserving ordinary entity and matter mentions.
    const withoutUntrustedSourceCitations = replaceChatCellCitationHrefs(
      replaceCanonicalChatSourceCitationHrefs(
        text,
        () => CHAT_UNRESOLVED_REF_HREF,
      ),
      () => CHAT_UNRESOLVED_REF_HREF,
    );
    return replaceCanonicalChatResourceHrefs(
      withoutUntrustedSourceCitations,
      ({ href, target }) => {
        switch (target.type) {
          case RESOURCE_TYPE.WORKSPACE:
            return `${CHAT_WORKSPACE_REF_PREFIX}${toMatterRef(
              brandPersistedWorkspaceId(target.resource.id),
            )}`;
          case RESOURCE_TYPE.ENTITY: {
            const entityWorkspaceId =
              target.location.type === "workspace"
                ? brandPersistedWorkspaceId(target.location.workspace.id)
                : defaultWorkspaceId;
            if (entityWorkspaceId === null) {
              return href;
            }
            return `${CHAT_ENTITY_REF_PREFIX}${toEntityRef({
              entityId: brandPersistedEntityId(target.resource.id),
              workspaceId: entityWorkspaceId,
            })}`;
          }
          case RESOURCE_TYPE.CASE_LAW_DECISION:
          case RESOURCE_TYPE.USER:
            return href;
          default:
            target satisfies never;
            return panic(`Unhandled target: ${String(target)}`);
        }
      },
    );
  };

  const resolveRefId = ({ kind, value }: ResolveRefIdProps): unknown => {
    if (typeof value !== "string") {
      return value;
    }

    switch (kind) {
      case "matter":
        return readRef(matterState, value) ?? value;
      case "entity":
        return readRef(entityState, value)?.entityId ?? value;
      case "property":
        return propertyState.refToTarget.get(value) ?? value;
      case "contact":
        return contactState.refToTarget.get(value) ?? value;
      default:
        kind satisfies never;
        return panic(`Unhandled kind: ${String(kind)}`);
    }
  };

  const resolveAssistantValueRefs = (value: unknown): unknown => {
    if (typeof value === "string") {
      return resolveAssistantTextRefs(value);
    }

    if (Array.isArray(value)) {
      return value.map((item) => resolveAssistantValueRefs(item));
    }

    if (!isPlainRecord(value)) {
      return value;
    }

    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        resolveAssistantValueRefs(child),
      ]),
    );
  };

  const toHydratedMatterRef = (
    value: unknown,
    inputState: ChatRefInputState,
  ) =>
    isPersistedIdForInput(value, inputState)
      ? toMatterRef(brandPersistedWorkspaceId(value))
      : value;

  const toHydratedPropertyRef = (
    value: unknown,
    inputState: ChatRefInputState,
  ) =>
    isPersistedIdForInput(value, inputState)
      ? toPropertyRef(brandPersistedPropertyId(value))
      : value;

  const toHydratedContactRef = (
    value: unknown,
    inputState: ChatRefInputState,
  ) =>
    isPersistedIdForInput(value, inputState)
      ? toContactRef(brandPersistedContactId(value))
      : value;

  const toHydratedEntityRef = ({
    entityId,
    inputState,
    workspaceId,
  }: {
    entityId: unknown;
    inputState: ChatRefInputState;
    workspaceId: unknown;
  }) => {
    if (!isPersistedIdForInput(entityId, inputState)) {
      return entityId;
    }

    if (!isPersistedIdForInput(workspaceId, inputState)) {
      const matchingRefs = [...entityState.refToTarget.entries()]
        .filter(([, target]) => target.entityId === entityId)
        .map(([ref]) => ref);

      return matchingRefs.length === 1 ? matchingRefs[0] : entityId;
    }

    return toEntityRef({
      entityId: brandPersistedEntityId(entityId),
      workspaceId: brandPersistedWorkspaceId(workspaceId),
    });
  };

  const hydrateRefId = ({
    inputState,
    kind,
    value,
    workspaceId,
  }: HydrateRefIdProps): unknown => {
    switch (kind) {
      case "matter":
        return toHydratedMatterRef(value, inputState);
      case "entity":
        return toHydratedEntityRef({
          entityId: value,
          inputState,
          workspaceId,
        });
      case "contact":
        return toHydratedContactRef(value, inputState);
      case "property":
        return toHydratedPropertyRef(value, inputState);
      default:
        kind satisfies never;
        return panic(`Unhandled kind: ${String(kind)}`);
    }
  };

  const hydrateAssistantValueRefs = (value: unknown): unknown => {
    if (typeof value === "string") {
      return hydrateAssistantTextRefs(value);
    }

    if (Array.isArray(value)) {
      return value.map((item) => hydrateAssistantValueRefs(item));
    }

    if (!isPlainRecord(value)) {
      return value;
    }

    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        hydrateAssistantValueRefs(child),
      ]),
    );
  };

  const workspaceIdsOf = (
    marked: "observed" | "read",
  ): SafeId<"workspace">[] => {
    const ids = new Set<SafeId<"workspace">>();
    for (const ref of matterState[marked]) {
      const workspaceId = matterState.refToTarget.get(ref);
      if (workspaceId !== undefined) {
        ids.add(workspaceId);
      }
    }
    for (const ref of entityState[marked]) {
      const target = entityState.refToTarget.get(ref);
      if (target !== undefined) {
        ids.add(target.workspaceId);
      }
    }
    return [...ids];
  };

  const reportRestoreFailure = (
    binding: ChatRefBinding,
    outcome: Exclude<RestoreRefOutcome, "restored">,
  ) => {
    reportRefTelemetry({
      scope: {
        type: "handler",
        handlerId: `chat.restoreRefBinding.${binding.kind}.${outcome}`,
      },
      fingerprintKey: `chat.restoreRefBinding.${binding.kind}.${outcome}`,
      kind: binding.kind,
      outcome,
      ref: binding.ref,
    });
  };

  const restoreRefBinding = (binding: ChatRefBinding): RestoreRefOutcome => {
    switch (binding.kind) {
      case "contact": {
        const contactId = brandPersistedContactId(binding.contact.id);
        return restoreRef({
          key: contactId,
          ref: binding.ref,
          state: contactState,
          target: contactId,
        });
      }
      case "entity": {
        const target = {
          entityId: brandPersistedEntityId(binding.entity.id),
          workspaceId: brandPersistedWorkspaceId(binding.workspace.id),
        };
        return restoreRef({
          key: createEntityRefKey(target),
          ref: binding.ref,
          state: entityState,
          target,
        });
      }
      case "matter": {
        const workspaceId = brandPersistedWorkspaceId(binding.workspace.id);
        return restoreRef({
          key: workspaceId,
          ref: binding.ref,
          state: matterState,
          target: workspaceId,
        });
      }
      case "property": {
        const propertyId = brandPersistedPropertyId(binding.property.id);
        return restoreRef({
          key: propertyId,
          ref: binding.ref,
          state: propertyState,
          target: propertyId,
        });
      }
      case "source": {
        const target = parseCanonicalChatSourceCitationHref(binding.href);
        if (target === null) {
          return panic("Validated source ref binding has no canonical href");
        }
        return restoreRef({
          key: createSourceCitationRefKey(target),
          ref: binding.ref,
          state: sourceCitationState,
          target,
        });
      }
      default:
        binding satisfies never;
        return panic(`Unhandled ref binding: ${String(binding)}`);
    }
  };

  const refStates = [
    contactState,
    entityState,
    matterState,
    propertyState,
    sourceCitationState,
  ];
  // Retired first: a retired spelling names nothing even when a binding for
  // it is restored too, since the model may read it as it was first shown.
  for (const ref of retiredRefs) {
    const state = refStates.find(
      ({ prefix }) => parseRefCounter(prefix, ref) !== null,
    );
    const counter =
      state === undefined ? null : parseRefCounter(state.prefix, ref);
    if (state === undefined || counter === null) {
      continue;
    }
    state.counter = Math.max(state.counter, counter);
    state.conflicted.add(ref);
  }

  for (const binding of restoredBindings) {
    const outcome = restoreRefBinding(binding);
    if (outcome !== "restored") {
      reportRestoreFailure(binding, outcome);
    }
  }

  const toRefBinding = (ref: string): ChatRefBinding | null => {
    const contactId = contactState.refToTarget.get(ref);
    if (contactId !== undefined) {
      return {
        kind: "contact",
        ref,
        contact: resourceRef({ type: RESOURCE_TYPE.CONTACT, id: contactId }),
      };
    }
    const entity = entityState.refToTarget.get(ref);
    if (entity !== undefined) {
      return {
        kind: "entity",
        ref,
        entity: resourceRef({
          type: RESOURCE_TYPE.ENTITY,
          id: entity.entityId,
        }),
        workspace: toWorkspaceResource(entity.workspaceId),
      };
    }
    const workspaceId = matterState.refToTarget.get(ref);
    if (workspaceId !== undefined) {
      return {
        kind: "matter",
        ref,
        workspace: toWorkspaceResource(workspaceId),
      };
    }
    const propertyId = propertyState.refToTarget.get(ref);
    if (propertyId !== undefined) {
      return {
        kind: "property",
        ref,
        property: resourceRef({ type: RESOURCE_TYPE.PROPERTY, id: propertyId }),
      };
    }
    const source = sourceCitationState.refToTarget.get(ref);
    if (source !== undefined) {
      return { kind: "source", ref, href: toChatSourceCitationHref(source) };
    }
    return null;
  };

  const wasShown = (ref: string) =>
    [
      contactState,
      entityState,
      matterState,
      propertyState,
      sourceCitationState,
    ].some(({ shown }) => shown.has(ref));

  const collectRefBindings = ({
    values,
  }: ChatRefsWritten): ChatRefBinding[] => {
    const refs = new Set(
      values.flatMap((value) => findChatRefTokens(JSON.stringify(value))),
    );
    const bindings: ChatRefBinding[] = [];
    for (const ref of refs) {
      const binding = wasShown(ref) ? toRefBinding(ref) : null;
      if (binding !== null) {
        bindings.push(binding);
      }
    }
    return bindings;
  };

  const getShownRefBindings = (): ChatRefBinding[] => {
    const bindings: ChatRefBinding[] = [];
    for (const { shown } of refStates) {
      for (const ref of shown) {
        const binding = toRefBinding(ref);
        if (binding !== null) {
          bindings.push(binding);
        }
      }
    }
    return bindings;
  };

  const getRegisteredWorkspaceIds = (): SafeId<"workspace">[] => {
    const ids = new Set<SafeId<"workspace">>([
      ...matterState.refToTarget.values(),
      ...[...entityState.refToTarget.values()].map(
        (target) => target.workspaceId,
      ),
    ]);
    return [...ids];
  };

  const refFor = (binding: ChatRefBinding): string => {
    switch (binding.kind) {
      case "contact":
        return toContactRef(brandPersistedContactId(binding.contact.id));
      case "entity":
        return toEntityRef({
          entityId: brandPersistedEntityId(binding.entity.id),
          workspaceId: brandPersistedWorkspaceId(binding.workspace.id),
        });
      case "matter":
        return toMatterRef(brandPersistedWorkspaceId(binding.workspace.id));
      case "property":
        return toPropertyRef(brandPersistedPropertyId(binding.property.id));
      case "source": {
        const target = parseCanonicalChatSourceCitationHref(binding.href);
        if (target === null) {
          return panic("Validated source ref binding has no canonical href");
        }
        return toSourceCitationRef(target);
      }
      default:
        binding satisfies never;
        return panic(`Unhandled ref binding: ${String(binding)}`);
    }
  };

  const toDurableRefText = (text: string): ChatDurableRefText => {
    const linked = resolveAssistantTextRefs(text);
    const durable = linked.replaceAll(MINTED_REF_TOKEN_REGEX, (ref) => {
      const entity = entityState.refToTarget.get(ref);
      if (entity !== undefined) {
        return `[${DURABLE_REF_LABEL.entity}](${toChatResourceHref(
          toEntityResourceTarget(entity),
        )})`;
      }
      const workspaceId = matterState.refToTarget.get(ref);
      if (workspaceId !== undefined) {
        return `[${DURABLE_REF_LABEL.matter}](${toChatResourceHref({
          type: RESOURCE_TYPE.WORKSPACE,
          resource: toWorkspaceResource(workspaceId),
        })})`;
      }
      const source = sourceCitationState.refToTarget.get(ref);
      if (source !== undefined) {
        return `[${DURABLE_REF_LABEL.source}](${toChatSourceCitationHref(
          source,
        )})`;
      }
      return CHAT_UNAVAILABLE_REF_TEXT;
    });
    return v.parse(durableRefTextSchema, durable);
  };

  return {
    toDurableRefText,
    bindingOf: toRefBinding,
    refFor,
    getObservedWorkspaceIds: () => workspaceIdsOf("observed"),
    readMatters: (workspaceIds) => {
      for (const workspaceId of workspaceIds) {
        getOrCreateRef({
          key: workspaceId,
          purpose: REF_MINT_PURPOSE.register,
          state: matterState,
          target: workspaceId,
        });
      }
    },
    startReads: () => {
      matterState.read.clear();
      entityState.read.clear();
    },
    getReadWorkspaceIds: () => workspaceIdsOf("read"),
    getRegisteredWorkspaceIds,
    offerMatterRef: (workspaceId: SafeId<"workspace">) =>
      getOrCreateRef({
        key: workspaceId,
        purpose: REF_MINT_PURPOSE.offer,
        state: matterState,
        target: workspaceId,
      }),
    hydrateAssistantTextRefs,
    hydrateUserTextRefs,
    hydrateAssistantValueRefs,
    hydrateRefId,
    collectRefBindings,
    getShownRefBindings,
    resolveAssistantTextRefs,
    resolveAssistantValueRefs,
    resolveRefId,
    resolveEntityRefs: (refs: string[]) => {
      const resolved = resolveRefs({
        kind: "entity",
        refs,
        state: entityState,
      });

      if (Result.isError(resolved)) {
        return Result.err(resolved.error);
      }

      return Result.ok(resolved.value.map(({ entityId }) => entityId));
    },
    resolveEntityRefTargets: (refs: string[]) =>
      resolveRefs({
        kind: "entity",
        refs,
        state: entityState,
      }),
    resolveContactRefs: (refs: string[]) =>
      resolveRefs({
        kind: "contact",
        refs,
        state: contactState,
      }),
    resolveMatterRefs: (refs: string[]) =>
      resolveRefs({
        kind: "matter",
        refs,
        state: matterState,
      }),
    resolveParentRef: (ref: string | undefined) => {
      if (!ref) {
        return Result.ok(undefined);
      }

      const resolved = resolveRefs({
        kind: "entity",
        refs: [ref],
        state: entityState,
      });

      if (Result.isError(resolved)) {
        return Result.err(resolved.error);
      }

      return Result.ok(resolved.value.at(0)?.entityId);
    },
    resolvePropertyRefs: (refs: string[]) =>
      resolveRefs({
        kind: "property",
        refs,
        state: propertyState,
      }),
    toEntityRef,
    toContactRef,
    toMatterRef,
    toPropertyRef,
    toSourceCitationHref: toSourceCitationRefHref,
    toEntityMention: ({
      entityId,
      label,
      workspaceId,
    }: EntityTarget & { label: string }) => {
      const ref = toEntityRef({ entityId, workspaceId });
      return `[${escapeMarkdownLinkLabel(label)}](${CHAT_ENTITY_REF_PREFIX}${ref})`;
    },
    toMatterMention: ({
      label,
      workspaceId,
    }: {
      label: string;
      workspaceId: SafeId<"workspace">;
    }) => {
      const ref = toMatterRef(workspaceId);
      return `[${escapeMarkdownLinkLabel(label)}](${CHAT_WORKSPACE_REF_PREFIX}${ref})`;
    },
  };
};
