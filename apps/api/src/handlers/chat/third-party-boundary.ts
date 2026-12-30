import { convertSchemaToJsonSchema } from "@tanstack/ai";
import type {
  AnyServerTool,
  MCPToolSource,
  RunAgentResumeItem,
  ToolExecutionContext,
} from "@tanstack/ai";
import { panic, Result } from "better-result";

import { itemsAt, propertyAt } from "@stll/agent-input";
import type { SchemaPlace } from "@stll/agent-input";
import { createPipelineContext } from "@stll/anonymize";
import type { PipelineContext } from "@stll/anonymize";
import {
  CHAT_SEND_MODE,
  CHAT_TRANSPORT_ERROR_CODE,
} from "@stll/anonymize-chat";
import type {
  ChatSendMode,
  ChatTransportErrorCode,
} from "@stll/anonymize-chat";
import { CHAT_APPROVED_CALL_ENDED_ERROR } from "@stll/api-contract/chat-approved-call";
import type { ApprovedCallStart } from "@stll/api-contract/chat-approved-call";
import { externalMcpConnectorSlugOf } from "@stll/api-contract/chat-tool-grants";
import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTurns } from "@stll/concurrency/turns";
import type { RunInTurn } from "@stll/concurrency/turns";
import { decodeDeclared } from "@stll/mojibake/declared-charset";
import { isUuid } from "@stll/uuid-codec";

import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import {
  refuseAnonymizedCrossing,
  TOOL_REQUIRES_ANONYMIZATION_CODE,
} from "@/api/handlers/chat/anonymization-refusal";
import type { AnonymizationRefusalError } from "@/api/handlers/chat/anonymization-refusal";
import { CHAT_MAX_FILE_BYTES } from "@/api/handlers/chat/attachment-validation";
import type { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import {
  createChatAttachmentPart,
  getChatAttachmentFilename,
  getChatAttachmentMimeType,
  getChatAttachmentUrl,
  isAnswerFilePart,
  isChatAttachmentPart,
  isProviderVisibleChatPart,
} from "@/api/handlers/chat/chat-message-parts";
import {
  type KnownValue,
  knownValueRangesIn,
  type KnownValues,
  knownValuesOf,
} from "@/api/handlers/chat/known-value-forms";
import { sharedSpellingOf, valueKey } from "@/api/handlers/chat/same-value";
import { stripLazyToolFlag } from "@/api/handlers/chat/tools/lazy-tool-flag";
import { isRawModeOnlyChatTool } from "@/api/handlers/chat/tools/raw-mode-only-tools";
import {
  CHAT_TOOL_POLICY_KIND,
  getChatToolPolicy,
} from "@/api/handlers/chat/tools/tool-policy";
import type { ChatToolPolicyKind } from "@/api/handlers/chat/tools/tool-policy";
import type {
  ChatAnonRestoration,
  ChatAttachmentPart,
  ChatMessage,
} from "@/api/handlers/chat/types";
import { loadAnonymizationAllowlistCanonicals } from "@/api/lib/anonymization-allowlist";
import { loadAnonymizationGazetteerEntries } from "@/api/lib/anonymization-blacklist";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatTool, ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import {
  type ExactValues,
  exactValuesOf,
  mappedValuesReplacer,
  replaceExactValues,
} from "@/api/lib/chat/exact-values";
import { readPlaceholderOriginsOnTx } from "@/api/lib/chat/placeholder-origins";
import type {
  ConnectorAccount,
  PlaceholderOrigin,
  ReturnedValues,
} from "@/api/lib/chat/placeholder-origins";
import {
  PLACEHOLDER_LABEL_LENGTH_MAX,
  storedOriginalOf,
  storeThreadPlaceholders,
} from "@/api/lib/chat/thread-placeholders";
import type { ThreadPlaceholder } from "@/api/lib/chat/thread-placeholders";
import type { WaitingCallInputs } from "@/api/lib/chat/waiting-call-inputs";
import { parseDataUrl, toDataUrl } from "@/api/lib/data-url";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { ToolSchemaInput } from "@/api/lib/tanstack-ai-schema";
import { isRecord } from "@/api/lib/type-guards";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import { protectValuesForAnonymization } from "@/api/mcp/field-markers";

/**
 * How long the names of a boundary are kept: for its one request, or for as
 * long as the thread lives. A thread stores each before the text that shows it
 * leaves.
 */
type PlaceholderKeeping =
  | { type: "request" }
  | {
      type: "thread";
      safeDb: SafeDb;
      /** The values the thread has, stored or listed, under any label and as
       *  the thread stores them. */
      held: Set<string>;
      threadId: SafeId<"chatThread">;
      /** Names the values of one batch at a time. */
      inTurn: RunInTurn;
      /** Placeholder → original of those not stored yet. */
      unstored: Map<string, string>;
      /** What this request stored that services returned, by `originKeyOf`. */
      returned: Set<string>;
    };

export type ChatThirdPartyBoundary =
  | { type: "raw" }
  | {
      anonymizeFields?: typeof anonymizeTextFields | undefined;
      anonymizationScopeId: string;
      gazetteerEntries: ReturnType<typeof loadAnonymizationGazetteerEntries>;
      /**
       * Canonicals the user marked as "ignore" in the inspector
       * allowlist (workspace and org scopes). Pre-loaded once on
       * boundary creation so we don't hit the DB per anonymize
       * call. Doc-scope ignores are skipped here because chat
       * threads aren't tied to a specific entity in the current
       * shape.
       */
      excludedCanonicals: Promise<string[]>;
      keeping: PlaceholderKeeping;
      organizationId: SafeId<"organization">;
      /**
       * Shared pipeline context for every anonymization call on
       * this boundary. On the native pipeline (2.0+) this is only a
       * prepared-package assembly cache, not a placeholder-numbering
       * cache: reusing it across calls avoids re-assembling the same
       * config, but each `redactText` call numbers placeholders from
       * `[LABEL_1]` again. `placeholderOffsets` below rewrites each
       * batch into one continuous boundary-local numbering sequence.
       */
      pipelineContext: PipelineContext;
      /** Highest placeholder index seen per label after boundary-local rewrites. */
      placeholderOffsets: Map<string, number>;
      /** Provider-visible alias → late literal token restored at the boundary. */
      literalPlaceholderAliases: Map<string, string>;
      /** Prior requests' identities; only current provider input is restorable. */
      historicalRedactionMap: Map<string, string>;
      /** Indexed placeholders present literally in provider-bound source text,
       *  and those written there without their brackets, without them. */
      sourcePlaceholders: Set<string>;
      /**
       * Cumulative placeholder → original map across every
       * anonymization call on this boundary. Mutated as the request
       * progresses (user message, tool outputs, system text). The
       * stream-back path reads this to deanonymize assistant text /
       * tool outputs before they reach the user. Default operator
       * is "replace", which is reversible.
       */
      redactionMap: Map<string, string>;
      type: "anonymized";
    };

/** One entry of a message's list of placeholders; nulls where it is no pair. */
type ListedPlaceholder = {
  original: string | null;
  placeholder: string | null;
};

const UNREADABLE: ListedPlaceholder = { original: null, placeholder: null };

/** The placeholders `messages` list, oldest first: those earlier requests sent
 *  for the history a request reads. */
export const listedPlaceholdersOf = (
  messages: readonly Parameters<typeof chatMessageFromPersisted>[0][],
): ListedPlaceholder[] =>
  messages.flatMap(({ content }) => {
    const pairs: unknown = content.metadata?.anonRestorations?.pairs;
    if (pairs === undefined) {
      return [];
    }
    return Array.isArray(pairs)
      ? pairs.map((pair: unknown) =>
          isRecord(pair) &&
          typeof pair["original"] === "string" &&
          typeof pair["placeholder"] === "string"
            ? { original: pair["original"], placeholder: pair["placeholder"] }
            : UNREADABLE,
        )
      : [UNREADABLE];
  });

/** The next number under `label` that is not taken, which `offsets` then
 *  counts from. */
const nextFreePlaceholder = (
  offsets: Map<string, number>,
  {
    isTaken,
    label,
  }: { isTaken: (placeholder: string) => boolean; label: string },
): string => {
  let index = offsets.get(label) ?? 0;
  let placeholder: string;
  do {
    index += 1;
    if (!Number.isSafeInteger(index)) {
      panic("placeholder index exceeds the safe integer range");
    }
    placeholder = `[${label}_${String(index)}]`;
  } while (isTaken(placeholder));
  offsets.set(label, index);
  return placeholder;
};

/**
 * The placeholder maps a boundary starts from: every placeholder the history
 * it reads already sent, each naming the original it named then, and the
 * numbering continuing after the highest index per label. Anonymization
 * numbers each request from `[LABEL_1]`; starting from those names keeps an
 * original under the placeholder earlier requests gave it and gives a new
 * original an index none of them used, so one placeholder spelling never
 * names two values across that history (or in a message a continuation
 * finishes). Where stored turns already disagree, the earliest value keeps the
 * placeholder and each other one gets the next number nothing has; so does a
 * value under a placeholder without a number.
 */
const threadPlaceholderMaps = (
  restorations: readonly ChatAnonRestoration[],
) => {
  const historicalRedactionMap = new Map<string, string>();
  const placeholderOffsets = new Map<string, number>();
  const displaced: ChatAnonRestoration[] = [];
  for (const restoration of restorations) {
    const { original, placeholder } = restoration;
    const parsed = parseIndexedPlaceholder(placeholder);
    if (parsed === null) {
      displaced.push(restoration);
      continue;
    }
    placeholderOffsets.set(
      parsed.label,
      Math.max(placeholderOffsets.get(parsed.label) ?? 0, parsed.index),
    );
    const named = historicalRedactionMap.get(placeholder);
    if (named === undefined) {
      historicalRedactionMap.set(placeholder, original);
    } else if (named !== original) {
      displaced.push(restoration);
    }
  }
  const originals = new Set(historicalRedactionMap.values());
  for (const { original, placeholder } of displaced) {
    if (originals.has(original)) {
      continue;
    }
    originals.add(original);
    const next = nextFreePlaceholder(placeholderOffsets, {
      isTaken: (candidate) => historicalRedactionMap.has(candidate),
      label: parseIndexedPlaceholder(placeholder)?.label ?? PERSON_LABEL,
    });
    historicalRedactionMap.set(next, original);
  }
  return { historicalRedactionMap, originals, placeholderOffsets };
};

/** Where a new boundary keeps its names: nowhere, or with the thread, which
 *  has the `stored` ones. */
export type PlaceholderStore =
  | { type: "none" }
  | {
      type: "thread";
      safeDb: SafeDb;
      stored: readonly ThreadPlaceholder[];
      threadId: SafeId<"chatThread">;
    };

const placeholderNameOf = ({
  label,
  number,
}: Pick<ThreadPlaceholder, "label" | "number">): string =>
  `[${label}_${String(number)}]`;

/** The maps of a boundary: what its thread stored first, which keeps its
 *  names, then what the history adds, which is still to be stored. */
const startingPlaceholdersOf = (
  store: PlaceholderStore,
  threadRestorations: readonly ChatAnonRestoration[],
) => {
  const stored = store.type === "thread" ? store.stored : [];
  const { originals, ...maps } = threadPlaceholderMaps([
    ...stored.map((row) => ({
      original: row.original,
      placeholder: placeholderNameOf(row),
    })),
    ...threadRestorations,
  ]);
  if (store.type === "none") {
    return { ...maps, keeping: { type: "request" } as const };
  }
  const unstored = new Map(
    maps.historicalRedactionMap.entries().drop(stored.length),
  );
  const keeping: PlaceholderKeeping = {
    type: "thread",
    safeDb: store.safeDb,
    held: originals,
    threadId: store.threadId,
    inTurn: createTurns(),
    unstored,
    returned: new Set(),
  };
  return { ...maps, keeping };
};

export const createChatThirdPartyBoundary = ({
  anonymizeFields,
  anonymizationScopeId,
  organizationId,
  placeholderStore,
  scopedDb,
  sendMode,
  threadRestorations,
  workspaceId,
}: {
  anonymizeFields?: typeof anonymizeTextFields | undefined;
  anonymizationScopeId: string;
  organizationId: SafeId<"organization">;
  placeholderStore: PlaceholderStore;
  scopedDb: ScopedDb;
  sendMode: ChatSendMode;
  /** The restorations the history this request reads holds, oldest first
   *  (`listedPlaceholdersOf`). */
  threadRestorations: readonly ChatAnonRestoration[];
  /**
   * When the chat is workspace-scoped, the validated workspace
   * SafeId from the workspaceAccessMacro. Threads gazetteer
   * loading so workspace-specific terms join the org-wide
   * catalog. Omit for global threads.
   */
  workspaceId?: SafeId<"workspace"> | undefined;
}): ChatThirdPartyBoundary =>
  sendMode === CHAT_SEND_MODE.anonymized
    ? {
        type: "anonymized",
        anonymizeFields,
        anonymizationScopeId,
        gazetteerEntries: anonymizeFields
          ? Promise.resolve([])
          : loadAnonymizationGazetteerEntries({
              organizationId,
              // A global thread has no workspace tier to read.
              scope:
                workspaceId === undefined
                  ? { type: "organization" }
                  : { type: "workspace", workspaceId },
              scopedDb,
            }),
        excludedCanonicals: anonymizeFields
          ? Promise.resolve([])
          : loadAnonymizationAllowlistCanonicals({
              organizationId,
              scopeId: workspaceId,
              scopedDb,
            }),
        organizationId,
        pipelineContext: createPipelineContext(),
        ...startingPlaceholdersOf(placeholderStore, threadRestorations),
        redactionMap: new Map<string, string>(),
        literalPlaceholderAliases: new Map<string, string>(),
        sourcePlaceholders: new Set<string>(),
      }
    : { type: "raw" };

type AnonymizedTextFieldsResult = {
  entityCount: number;
  fields: string[];
  redactionMap: Map<string, string>;
};

const INDEXED_PLACEHOLDER =
  /^\[(?<label>[A-Z][A-Z0-9_]*)_(?<index>[1-9]\d*)\]$/u;
/** An indexed placeholder as a text may write it, with any backslashes before
 *  its brackets and underscores, or its name as a word of its own: one in
 *  brackets is part of the placeholder. What a source keeps from new values,
 *  what it has aliases for and what is restored without brackets are all read
 *  with it. */
const PLACEHOLDER_OR_NAME =
  /(?<!\\)\\*\[[A-Z](?:[A-Z0-9_]|\\+_)*\\*_\d+\\*\]|(?<![\p{L}\p{M}\p{N}_\\])[A-Z](?:[A-Z0-9_]|\\+_)*\\*_\d+(?![\p{L}\p{M}\p{N}]|\\*_)/gu;

/** The label and number of `placeholder`; none where a thread could not store
 *  the label. */
const parseIndexedPlaceholder = (
  placeholder: string,
): { label: string; index: number } | null => {
  const match = INDEXED_PLACEHOLDER.exec(placeholder);
  const label = match?.groups?.["label"];
  const indexText = match?.groups?.["index"];
  if (
    label === undefined ||
    indexText === undefined ||
    label.length > PLACEHOLDER_LABEL_LENGTH_MAX
  ) {
    return null;
  }
  const index = Number.parseInt(indexText, 10);
  return Number.isSafeInteger(index) ? { label, index } : null;
};

type ExistingPlaceholder = { original: string; placeholder: string };

/** The placeholders of a map by the spelling of their values. A boundary's
 *  maps only grow, and an iterator that has not ended goes on with the entries
 *  added since: `rest` is where the first `entries` of them end. */
const placeholdersBySpelling = new WeakMap<
  ReadonlyMap<string, string>,
  {
    bySpelling: Map<string, ExistingPlaceholder[]>;
    entries: number;
    rest: MapIterator<[string, string]>;
  }
>();

const placeholdersSpelledAs = (
  entries: ReadonlyMap<string, string>,
  spelling: string,
): readonly ExistingPlaceholder[] => {
  const index = placeholdersBySpelling.get(entries) ?? {
    bySpelling: new Map<string, ExistingPlaceholder[]>(),
    entries: 0,
    rest: entries.entries(),
  };
  placeholdersBySpelling.set(entries, index);
  // Asked for no more than there is: an iterator that has ended stays so.
  for (; index.entries < entries.size; index.entries += 1) {
    const next = index.rest.next();
    if (next.done) {
      return panic("A placeholder map lost an entry");
    }
    const [placeholder, original] = next.value;
    const key = sharedSpellingOf(original);
    const alike = arrayOrEmpty(index.bySpelling.get(key));
    alike.push({ original, placeholder });
    index.bySpelling.set(key, alike);
  }
  return arrayOrEmpty(index.bySpelling.get(spelling));
};

/** The placeholder a value has under `label`, with the spelling it stands for:
 *  the value's own, or one that shares the placeholder. */
const findExistingPlaceholderInMap = ({
  boundary,
  entries,
  label,
  original,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  entries: ReadonlyMap<string, string>;
  label: string;
  original: string;
}): ExistingPlaceholder | null => {
  let shared: ExistingPlaceholder | null = null;
  for (const { original: mappedOriginal, placeholder } of placeholdersSpelledAs(
    entries,
    sharedSpellingOf(original),
  )) {
    if (
      boundary.sourcePlaceholders.has(placeholder) &&
      literalAliasOf(boundary, placeholder) === undefined
    ) {
      continue;
    }
    const parsed = parseIndexedPlaceholder(placeholder);
    if (parsed?.label !== label) {
      continue;
    }
    if (mappedOriginal === original) {
      return { original, placeholder };
    }
    shared ??= { original: mappedOriginal, placeholder };
  }
  return shared;
};

const findExistingPlaceholder = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  label: string,
  original: string,
): ExistingPlaceholder | null =>
  findExistingPlaceholderInMap({
    boundary,
    entries: boundary.redactionMap,
    label,
    original,
  }) ??
  findExistingPlaceholderInMap({
    boundary,
    entries: boundary.historicalRedactionMap,
    label,
    original,
  });

const reserveSourcePlaceholders = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  fields: string[],
) => {
  for (const field of fields) {
    for (const [written] of field.matchAll(PLACEHOLDER_OR_NAME)) {
      boundary.sourcePlaceholders.add(
        written.includes("\\") ? written.replaceAll(/[\\[\]]/gu, "") : written,
      );
    }
  }
};

const LITERAL_LABEL = "LITERAL_PLACEHOLDER";

/** The alias `written` was sent as, if a source of the boundary held it. */
const literalAliasOf = (
  {
    literalPlaceholderAliases,
  }: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  written: string,
): string | undefined =>
  placeholdersSpelledAs(
    literalPlaceholderAliases,
    sharedSpellingOf(written),
  ).find(({ original }) => original === written)?.placeholder;

/**
 * `text` with each placeholder it writes that the boundary could restore sent
 * as an alias. Each spelling has one of its own, whichever source writes it,
 * so it comes back as it was written.
 */
const encodeLateLiteralPlaceholders = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  text: string,
): string => {
  const isRestorable = (placeholder: string): boolean =>
    boundary.redactionMap.has(placeholder) ||
    boundary.historicalRedactionMap.has(placeholder) ||
    boundary.literalPlaceholderAliases.has(placeholder);
  return text.replace(PLACEHOLDER_OR_NAME, (written) => {
    if (!isRestorable(written.replaceAll("\\", ""))) {
      return written;
    }
    const known = literalAliasOf(boundary, written);
    if (known !== undefined) {
      return known;
    }
    const alias = nextFreePlaceholder(boundary.placeholderOffsets, {
      isTaken: (placeholder) =>
        isRestorable(placeholder) ||
        boundary.sourcePlaceholders.has(placeholder) ||
        boundary.sourcePlaceholders.has(placeholder.slice(1, -1)),
      label: LITERAL_LABEL,
    });
    boundary.literalPlaceholderAliases.set(alias, written);
    boundary.sourcePlaceholders.add(alias);
    return alias;
  });
};

type BoundarySources = {
  boundary: ChatThirdPartyBoundary;
  messages?: readonly ChatMessage[] | undefined;
  resume?: readonly RunAgentResumeItem[] | undefined;
  texts?: readonly string[] | undefined;
  tools?: readonly (ChatToolMap | undefined)[] | undefined;
};

/**
 * Take the placeholder-like tokens written in a request's sources as text: no
 * value is numbered with one of them. Every source is named; of a message it is
 * the parts, whole, since a provider can be sent any of their fields, and not
 * the metadata the server keeps beside them.
 */
export const reserveThirdPartyBoundarySourcePlaceholders = ({
  boundary,
  messages,
  resume,
  texts,
  tools,
}: BoundarySources) => {
  if (boundary.type === "raw") {
    return;
  }
  reservePlaceholdersWithin(boundary, [
    arrayOrEmpty(messages).map(({ parts }) => parts),
    resume,
    texts,
    tools,
  ]);
};

/** The same for every string within `value`, its keys included. */
const reservePlaceholdersWithin = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  value: unknown,
) => {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      reserveSourcePlaceholders(boundary, [current]);
      continue;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      ArrayBuffer.isView(current) ||
      seen.has(current)
    ) {
      continue;
    }
    seen.add(current);
    for (const key of Object.keys(current)) {
      pending.push(key);
    }
    for (const nested of Object.values(current)) {
      pending.push(nested);
    }
  }
};

const boundaryForcedSensitiveValues = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
): string[] => [boundary.organizationId, boundary.anonymizationScopeId];

const boundarySensitiveSurfaces = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  text: string,
): string[] => {
  const normalizedText = text.toLowerCase();
  const surfaces = new Set<string>();
  for (const forcedValue of boundaryForcedSensitiveValues(boundary)) {
    if (forcedValue.length === 0) {
      continue;
    }
    const normalizedForcedValue = forcedValue.toLowerCase();
    let offset = normalizedText.indexOf(normalizedForcedValue);
    while (offset !== -1) {
      surfaces.add(text.slice(offset, offset + forcedValue.length));
      offset = normalizedText.indexOf(
        normalizedForcedValue,
        offset + forcedValue.length,
      );
    }
  }
  return [...surfaces];
};

const forcedSensitiveValuesForFields = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  fields: readonly string[],
): string[] => {
  const values = new Set(boundaryForcedSensitiveValues(boundary));
  for (const field of fields) {
    for (const surface of boundarySensitiveSurfaces(boundary, field)) {
      values.add(surface);
    }
  }
  return [...values];
};

const protectBoundaryPlaceholders = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  fields: string[],
) =>
  protectValuesForAnonymization({
    fields,
    values: [...boundary.redactionMap.keys()],
  });

/** The next number under `label` that names nothing yet: no value of this
 *  thread or batch, and no text of its sources, with brackets or without. */
const allocatePlaceholder = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  { batch, label }: { batch: ReadonlyMap<string, unknown>; label: string },
): string =>
  nextFreePlaceholder(boundary.placeholderOffsets, {
    isTaken: (placeholder) =>
      boundary.sourcePlaceholders.has(placeholder) ||
      boundary.sourcePlaceholders.has(placeholder.slice(1, -1)) ||
      boundary.redactionMap.has(placeholder) ||
      boundary.historicalRedactionMap.has(placeholder) ||
      batch.has(placeholder),
    label,
  });

const rewriteBoundaryPlaceholders = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  result: AnonymizedTextFieldsResult,
): AnonymizedTextFieldsResult => {
  const replacements = new Map<string, string>();
  const redactionMap = new Map<string, string>();

  for (const [placeholder, original] of result.redactionMap) {
    const label = parseIndexedPlaceholder(placeholder)?.label ?? PERSON_LABEL;
    const existing = findExistingPlaceholder(boundary, label, original);
    if (existing !== null) {
      replacements.set(placeholder, existing.placeholder);
      redactionMap.set(existing.placeholder, existing.original);
      continue;
    }

    const nextPlaceholder = allocatePlaceholder(boundary, {
      batch: redactionMap,
      label,
    });
    replacements.set(placeholder, nextPlaceholder);
    redactionMap.set(nextPlaceholder, original);
  }

  return {
    ...result,
    fields: result.fields.map(mappedValuesReplacer(replacements)),
    redactionMap,
  };
};

/** Adds what this request sends to what it can restore. The one place that
 *  does, so no name leaves that the thread does not come to store. */
const addRedactions = (
  {
    historicalRedactionMap,
    keeping,
    redactionMap,
  }: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  added: Iterable<readonly [placeholder: string, original: string]>,
) => {
  for (const [placeholder, original] of added) {
    if (redactionMap.has(placeholder)) {
      continue;
    }
    redactionMap.set(placeholder, original);
    if (keeping.type === "thread" && !historicalRedactionMap.has(placeholder)) {
      keeping.unstored.set(placeholder, original);
    }
  }
};

/**
 * Takes over what other requests of the thread stored since. A value that lost
 * its number to theirs is sent under the one they gave it, or under the next
 * free one. Only names that no text shows yet are taken back, and the maps are
 * new ones, since what is read into them counts on them to grow only.
 */
const adoptThreadPlaceholders = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  keeping: Extract<PlaceholderKeeping, { type: "thread" }>,
  thread: readonly ThreadPlaceholder[],
) => {
  const stored = new Map(
    thread.map((row) => [placeholderNameOf(row), row.original] as const),
  );
  const named = new Set(
    thread.map(({ label, original }) => `${label}:${original}`),
  );
  const isNamed = (label: string, original: string) =>
    named.has(`${label}:${storedOriginalOf(original)}`);
  const displaced = [...keeping.unstored].flatMap(([placeholder, original]) => {
    const kept = stored.get(placeholder);
    const label = parseIndexedPlaceholder(placeholder)?.label ?? PERSON_LABEL;
    const isLost =
      kept === undefined
        ? isNamed(label, original)
        : kept !== storedOriginalOf(original);
    return isLost ? [{ label, original, placeholder }] : [];
  });
  const lost = new Set(displaced.map(({ placeholder }) => placeholder));
  boundary.redactionMap = new Map(
    boundary.redactionMap.entries().filter(([name]) => !lost.has(name)),
  );
  const historical = new Map([
    ...stored,
    ...boundary.historicalRedactionMap
      .entries()
      .filter(([name]) => !lost.has(name)),
  ]);
  boundary.historicalRedactionMap = historical;
  for (const { original } of thread) {
    keeping.held.add(original);
  }
  keeping.unstored = new Map(
    keeping.unstored
      .entries()
      .filter(([name]) => !stored.has(name) && !lost.has(name)),
  );
  // Counted again from the names that are left. A number the thread skipped
  // could go to a value it has, which another request then finds free.
  boundary.placeholderOffsets.clear();
  for (const name of historical.keys()) {
    const parsed = parseIndexedPlaceholder(name);
    if (parsed !== null) {
      boundary.placeholderOffsets.set(
        parsed.label,
        Math.max(
          boundary.placeholderOffsets.get(parsed.label) ?? 0,
          parsed.index,
        ),
      );
    }
  }
  for (const { label, original } of displaced) {
    if (isNamed(label, original)) {
      continue;
    }
    const next = allocatePlaceholder(boundary, { batch: historical, label });
    historical.set(next, original);
    keeping.unstored.set(next, original);
  }
  return { renamed: displaced.length > 0 };
};

type RestorationMode = "lenient" | "strict";

/** Told each placeholder a restoration replaced and the text it wrote. */
export type RestorationListener = (restoration: ChatAnonRestoration) => void;

type RestorableToken =
  | { type: "redaction"; restoration: ChatAnonRestoration }
  | { type: "literal"; text: string };

type PlaceholderReplacer = {
  /** The placeholders written without their brackets. */
  bare: ReadonlySet<string>;
  exact: ExactValues;
  lookup: ReadonlyMap<string, RestorableToken>;
};

/**
 * Reads the text a placeholder is restored as, with the pair that lists it.
 * The replacer writes `original` and an answer stores the pair, so the text
 * written and the text listed are the same one. The literal aliases are read
 * when the reader is made: one made later knows those added since.
 */
export const boundaryRestorationReader = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
): ((placeholder: string) => ChatAnonRestoration | undefined) => {
  const withLiterals = mappedValuesReplacer(boundary.literalPlaceholderAliases);
  return (placeholder) => {
    const original = boundary.redactionMap.get(placeholder);
    return original === undefined
      ? undefined
      : { original: withLiterals(original), placeholder };
  };
};

const buildPlaceholderReplacer = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  mode: RestorationMode,
): PlaceholderReplacer | null => {
  const lookup = new Map<string, RestorableToken>();
  const bare = new Set<string>();
  const add = (placeholder: string, token: RestorableToken) => {
    if (!lookup.has(placeholder)) {
      lookup.set(placeholder, token);
    }
    if (mode === "strict" || !INDEXED_PLACEHOLDER.test(placeholder)) {
      return;
    }
    const inner = placeholder.slice(1, -1);
    if (!lookup.has(inner)) {
      lookup.set(inner, token);
      bare.add(inner);
    }
  };
  const restorationOf = boundaryRestorationReader(boundary);
  for (const placeholder of boundary.redactionMap.keys()) {
    const restoration = restorationOf(placeholder);
    if (restoration !== undefined) {
      add(placeholder, { type: "redaction", restoration });
    }
  }
  // Without brackets an alias is a word a source may write itself.
  for (const [alias, literal] of boundary.literalPlaceholderAliases) {
    lookup.set(alias, { type: "literal", text: literal });
  }
  return lookup.size === 0
    ? null
    : { bare, exact: exactValuesOf(lookup.keys()), lookup };
};

type CachedReplacer = {
  literals: number;
  redactions: number;
  replacer: PlaceholderReplacer | null;
};

const replacerCaches = {
  lenient: new WeakMap<Map<string, string>, CachedReplacer>(),
  strict: new WeakMap<Map<string, string>, CachedReplacer>(),
} satisfies Record<
  RestorationMode,
  WeakMap<Map<string, string>, CachedReplacer>
>;

/** The replacer over everything the boundary names now. Both maps only grow,
 *  so their sizes say whether a cached one still holds. */
const placeholderReplacerOf = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  mode: RestorationMode,
): PlaceholderReplacer | null => {
  const cache = replacerCaches[mode];
  const literals = boundary.literalPlaceholderAliases.size;
  const redactions = boundary.redactionMap.size;
  const cached = cache.get(boundary.redactionMap);
  if (cached?.literals === literals && cached.redactions === redactions) {
    return cached.replacer;
  }
  const replacer = buildPlaceholderReplacer(boundary, mode);
  cache.set(boundary.redactionMap, { literals, redactions, replacer });
  return replacer;
};

/** The placeholder a text writes with backslashes inside its brackets. One
 *  before a placeholder that is written plainly is text beside it. */
const escapedPlaceholderIn = (written: string): string | null => {
  const open = written.indexOf("[");
  return open === -1 || !written.includes("\\", open)
    ? null
    : written.replaceAll("\\", "");
};

/**
 * One pass, so a text it writes is never read as a placeholder again, and
 * the listener is told by the same step that writes it.
 */
const restorePlaceholders = (
  text: string,
  { bare, exact, lookup }: PlaceholderReplacer,
  {
    onRestored,
    write = (value) => value,
  }: {
    onRestored?: RestorationListener | undefined;
    /** How `text` spells a value. */
    write?: (value: string) => string;
  } = {},
): string => {
  // Brackets are token boundaries already. The bare form is one only as a whole
  // name, so `PERSON_10` is not read as `PERSON_1` and a `0`.
  const nameEnds = new Map<number, number>();
  const replace = (match: string): string => {
    const token = lookup.get(match);
    if (token === undefined) {
      return match;
    }
    if (token.type === "literal") {
      return write(token.text);
    }
    onRestored?.(token.restoration);
    return write(token.restoration.original);
  };
  const replaceBetween = (from: number, to: number): string =>
    replaceExactValues(text.slice(from, to), {
      exact,
      fits: (value, start, end) =>
        !bare.has(value) || nameEnds.get(from + start) === from + end,
      replace,
    });
  if (bare.size === 0 && !text.includes("\\")) {
    return replaceBetween(0, text.length);
  }
  // A source's own escaped spelling was sent as an alias, so one that comes
  // back stands for what the placeholder does.
  const escaped: { end: number; start: number; token: string }[] = [];
  for (const { 0: written, index } of text.matchAll(PLACEHOLDER_OR_NAME)) {
    const end = index + written.length;
    nameEnds.set(index, end);
    const placeholder = escapedPlaceholderIn(written);
    if (placeholder !== null && lookup.has(placeholder)) {
      escaped.push({ end, start: index, token: placeholder });
    }
  }
  let restored = "";
  let read = 0;
  for (const { end, start, token } of escaped) {
    restored += replaceBetween(read, start) + replace(token);
    read = end;
  }
  return restored + replaceBetween(read, text.length);
};

/**
 * Reverse the anonymization for outgoing assistant content. No-op
 * for raw boundaries and for placeholders not seen on the way in
 * (so hallucinated `[PERSON_99]` stays as-is rather than
 * substituting wrong text).
 */
export const deanonymizeFromBoundary = ({
  boundary,
  text,
}: {
  boundary: ChatThirdPartyBoundary;
  text: string;
}): string => {
  if (boundary.type === "raw") {
    return text;
  }
  const replacer = placeholderReplacerOf(boundary, "strict");
  return replacer === null ? text : restorePlaceholders(text, replacer);
};

/** Restores a piece of JSON text, such as a call's streamed arguments, as
 *  leniently as a call's input. A placeholder in JSON stands in a string, so
 *  its value is written as the content of one. */
export const deanonymizeJsonFromBoundary = (
  boundary: ChatThirdPartyBoundary,
  json: string,
  onRestored: RestorationListener,
): string => {
  if (boundary.type === "raw") {
    return json;
  }
  const replacer = placeholderReplacerOf(boundary, "lenient");
  return replacer === null
    ? json
    : restorePlaceholders(json, replacer, {
        onRestored,
        write: (value) => JSON.stringify(value).slice(1, -1),
      });
};

/**
 * Recursively swap placeholders back to originals inside a value
 * tree.
 *
 * `mode` defaults to "strict" (only `[PERSON_1]` matches), used by
 * the assistant-output rehydration path so unrelated all-caps text
 * isn't accidentally swapped.
 *
 * `mode: "lenient"` *also* matches the bracketless inner form
 * (`PERSON_1`). The LLM regularly drops the brackets when copying
 * a placeholder into a JSON tool argument — without lenient
 * matching, the internal DB lookup queries the literal string
 * "PERSON_1" and finds nothing.
 */
export const deanonymizeUnknownStringsFromBoundary = (
  boundary: ChatThirdPartyBoundary,
  value: unknown,
  mode: RestorationMode = "strict",
  onRestored?: RestorationListener,
): unknown => {
  if (boundary.type === "raw") {
    return value;
  }
  const replacer = placeholderReplacerOf(boundary, mode);
  return replacer === null
    ? value
    : restoreStrings(value, (text) =>
        restorePlaceholders(text, replacer, { onRestored }),
      );
};

const INDEXED_PLACEHOLDER_ANYWHERE = /\[[A-Z][A-Z0-9_]*_\d+\]/u;

type RestoredText = {
  /** False when a placeholder this boundary cannot name stays in the text. */
  complete: boolean;
  text: string;
};

/**
 * Restore model-written text that will be saved or shown with the real
 * values: every placeholder this boundary sent, bracketed or bare, becomes
 * its original. A placeholder it never sent (one the model made up) cannot
 * be restored, so the result says the text is incomplete instead of letting
 * it pass as filled.
 */
export const restoreTextFromBoundary = (
  boundary: ChatThirdPartyBoundary,
  text: string,
): RestoredText => {
  if (boundary.type === "raw") {
    return { complete: true, text };
  }
  const restored = deanonymizeUnknownStringsFromBoundary(
    boundary,
    text,
    "lenient",
  );
  const restoredText = typeof restored === "string" ? restored : text;
  return {
    complete: !INDEXED_PLACEHOLDER_ANYWHERE.test(restoredText),
    text: restoredText,
  };
};

/** Whether a restored value tree still holds a placeholder the boundary
 *  cannot name, anywhere in its strings and keys. */
export const holdsUnrestoredPlaceholder = (
  boundary: ChatThirdPartyBoundary,
  value: unknown,
): boolean => {
  if (boundary.type === "raw") {
    return false;
  }
  if (typeof value === "string") {
    return INDEXED_PLACEHOLDER_ANYWHERE.test(value);
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return Object.entries(value).some(
    ([key, nested]) =>
      INDEXED_PLACEHOLDER_ANYWHERE.test(key) ||
      holdsUnrestoredPlaceholder(boundary, nested),
  );
};

/**
 * `entries` as an object, each key as `restore` gives it. A name two keys want
 * goes to the one that is written so, or to the first; the other keeps its own
 * spelling, so no entry replaces another.
 */
const withRestoredKeys = (
  entries: readonly (readonly [key: string, value: unknown])[],
  restore: (key: string) => string,
): object => {
  const names = entries.map(([key]) => restore(key));
  // A key back in its own spelling can take a name another one got, and each
  // round puts at least one back, so this ends with every name once.
  for (let clashes = true; clashes;) {
    clashes = false;
    const holders = new Map<string, number>();
    for (const [index, [key]] of entries.entries()) {
      if (names.at(index) === key) {
        holders.set(key, index);
      }
    }
    for (const [index, [key]] of entries.entries()) {
      const name = names.at(index) ?? key;
      const holder = holders.get(name) ?? index;
      holders.set(name, holder);
      if (holder !== index) {
        names[index] = key;
        clashes = true;
      }
    }
  }
  return Object.fromEntries(
    entries.map(([key, value], index) => [names.at(index) ?? key, value]),
  );
};

const restoreStrings = (
  value: unknown,
  restore: (text: string) => string,
): unknown => {
  if (typeof value === "string") {
    return restore(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => restoreStrings(item, restore));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return withRestoredKeys(
    Object.entries(value).map(([key, nested]) => [
      key,
      restoreStrings(nested, restore),
    ]),
    restore,
  );
};

type BoundaryRefusal = AnonymizationRefusalError;

/**
 * Nothing reaches the provider when anonymization did not complete: the
 * anonymizer failed (`pipeline_error`), or the field structure it was given
 * did not survive it (`field_boundary`), or the thread did not store the names
 * it gave (`placeholder_store`).
 */
const anonymizationFailure = (
  reason: "field_boundary" | "pipeline_error" | "placeholder_store",
  cause: unknown,
): BoundaryRefusal =>
  refuseAnonymizedCrossing({
    cause,
    message: "Failed to anonymize content before sending it to the AI.",
    code: CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
    reason,
    site: "text_batch",
    status: 500,
  });

/** A thread that has as many values as it can keep takes no new one. */
export const threadPlaceholderLimitRefusal = (): BoundaryRefusal =>
  refuseAnonymizedCrossing({
    message:
      "This chat has reached the limit of names and details it can keep anonymous.",
    code: CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached,
    reason: "value_limit",
    site: "text_batch",
    status: 422,
  });

const UNREADABLE_PLACEHOLDERS_SINK = failureSink({
  event: "chat.anonymization_unreadable_placeholders",
  expected: [],
});

/** A thread whose list of placeholders does not read cannot say which it has
 *  given. */
export const unreadablePlaceholdersRefusal = (): BoundaryRefusal => {
  const refusal = anonymizationFailure(
    "placeholder_store",
    "A message lists placeholders that do not read",
  );
  observeFailure(refusal, { sink: UNREADABLE_PLACEHOLDERS_SINK });
  return refusal;
};

type ThreadKeeping = Extract<PlaceholderKeeping, { type: "thread" }>;

type BatchWriter = {
  write: () => Result<void, BoundaryRefusal>;
  /** What a connected service returned under the names `write` gave, where the
   *  batch is its result and the thread does not have all of it yet. */
  returnedIn?:
    ((keeping: ThreadKeeping) => ReturnedValues | undefined) | undefined;
};

const originKeyOf = (
  { sourceKey }: ConnectorAccount,
  { label, number }: Pick<PlaceholderOrigin, "label" | "number">,
): string => `${sourceKey}:${label}_${String(number)}`;

/** How often one batch names its values again because other requests of the
 *  thread took the numbers first. */
const NAMING_ATTEMPTS_MAX = 5;

/**
 * Writes a batch and stores the names it gives, before anything it wrote is
 * handed on: a text shows only what the thread stored. `write` runs again
 * after a number was lost, and then finds each value under the name it has.
 */
const writeAndKeep = async (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  keeping: Extract<PlaceholderKeeping, { type: "thread" }>,
  { returnedIn, write }: BatchWriter,
): Promise<Result<void, BoundaryRefusal>> => {
  for (let attempt = 0; attempt < NAMING_ATTEMPTS_MAX; attempt += 1) {
    const written = write();
    if (Result.isError(written)) {
      return written;
    }
    const returned = returnedIn?.(keeping);
    if (keeping.unstored.size === 0 && returned === undefined) {
      return written;
    }
    const kept = await storeThreadPlaceholders({
      addsValues: keeping.unstored
        .values()
        .some((original) => !keeping.held.has(storedOriginalOf(original))),
      placeholders: [...keeping.unstored].map(([placeholder, original]) => {
        const { index, label } =
          parseIndexedPlaceholder(placeholder) ??
          panic("A placeholder to store has no number");
        return { label, number: index, original };
      }),
      returned,
      safeDb: keeping.safeDb,
      threadId: keeping.threadId,
    });
    if (Result.isError(kept)) {
      return Result.err(anonymizationFailure("placeholder_store", kept.error));
    }
    if (kept.value.type === "stored") {
      for (const original of keeping.unstored.values()) {
        keeping.held.add(storedOriginalOf(original));
      }
      keeping.unstored.clear();
      const { returned: stored } = kept.value;
      if (stored !== undefined) {
        for (const origin of stored.origins) {
          keeping.returned.add(originKeyOf(stored.account, origin));
        }
      }
      return written;
    }
    if (kept.value.type === "limit") {
      return Result.err(threadPlaceholderLimitRefusal());
    }
    const { thread } = kept.value;
    if (thread.type === "overflow") {
      return Result.err(threadPlaceholderLimitRefusal());
    }
    const { renamed } = adoptThreadPlaceholders(boundary, keeping, thread.rows);
    if (!renamed && keeping.unstored.size === 0 && returned === undefined) {
      return written;
    }
  }
  return Result.err(
    anonymizationFailure(
      "placeholder_store",
      "Other requests of the thread took every number this one tried",
    ),
  );
};

/** One batch at a time: the next names its values once this one's are kept. */
const inPlaceholderTurn = async (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  writer: BatchWriter,
): Promise<Result<void, BoundaryRefusal>> => {
  const { keeping } = boundary;
  if (keeping.type === "request") {
    return writer.write();
  }
  return await keeping.inTurn(
    async () => await writeAndKeep(boundary, keeping, writer),
  );
};

type TextReplacement =
  | {
      type: "replace";
      text: string;
      apply: (value: string) => void;
    }
  /** An object key, which rows repeat: read once however often it occurs. */
  | {
      type: "replace-key";
      text: string;
      apply: (value: string) => void;
    }
  | {
      type: "reject-if-changed";
      text: string;
      code: ChatTransportErrorCode;
      message: string;
    };

/** A replacement only puts a text in its place. What is read from a whole
 *  value (its JSON) is read by its finish step, which runs after every
 *  replacement of the batch. A batch whose names changed runs its steps
 *  again, so each writes the whole of what it writes. */
type BatchStep = TextReplacement | { type: "finish"; finish: () => void };

type DetectedFields = {
  /** The fields with the boundary's names for what was found in them. The
   *  caller adds the returned `redactionMap` once it accepts the fields. */
  name: () => Result<AnonymizedTextFieldsResult, BoundaryRefusal>;
};

/**
 * Anonymize already-encoded fields in one call with the boundary's issued
 * placeholders protected; naming them renumbers and restores them. Any
 * failure, a damaged field structure included, is a refusal: nothing is
 * forwarded.
 */
const anonymizeBoundaryFields = async ({
  boundary,
  encodedFields,
  sourceFields,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  encodedFields: string[];
  sourceFields: string[];
}): Promise<Result<DetectedFields, BoundaryRefusal>> => {
  const anonymizeFields = boundary.anonymizeFields ?? anonymizeTextFields;
  const protectedInput = protectBoundaryPlaceholders(boundary, encodedFields);
  if (Result.isError(protectedInput)) {
    return Result.err(
      anonymizationFailure("field_boundary", protectedInput.error),
    );
  }
  const anonymized = await Result.tryPromise({
    try: async () =>
      await anonymizeFields({
        context: boundary.pipelineContext,
        fields: protectedInput.value.fields,
        forcedSensitiveValues: forcedSensitiveValuesForFields(
          boundary,
          sourceFields,
        ),
        catalogs: {
          type: "preloaded",
          excludedCanonicals: await boundary.excludedCanonicals,
          gazetteerEntries: await boundary.gazetteerEntries,
        },
        organizationId: boundary.organizationId,
        workspaceId: boundary.anonymizationScopeId,
      }),
    catch: (cause) => anonymizationFailure("pipeline_error", cause),
  });
  if (Result.isError(anonymized)) {
    return Result.err(anonymized.error);
  }
  if (Result.isError(anonymized.value)) {
    return Result.err(
      anonymizationFailure("field_boundary", anonymized.value.error),
    );
  }

  const detected = anonymized.value.value;
  return Result.ok({
    name: () => {
      const rewritten = rewriteBoundaryPlaceholders(boundary, detected);
      const restored = protectedInput.value.restore(rewritten.fields);
      return Result.isError(restored)
        ? Result.err(anonymizationFailure("field_boundary", restored.error))
        : Result.ok({ ...rewritten, fields: restored.value });
    },
  });
};

export const prepareTextForThirdParty = async ({
  boundary,
  text,
}: {
  boundary: ChatThirdPartyBoundary;
  text: string;
}): Promise<Result<string, BoundaryRefusal>> => {
  if (boundary.type === "raw" || text.length === 0) {
    return Result.ok(text);
  }

  let prepared = text;
  const batch = await prepareTextBatchForThirdParty({
    boundary,
    steps: [
      {
        type: "replace",
        text,
        apply: (value) => {
          prepared = value;
        },
      },
    ],
  });
  if (Result.isError(batch)) {
    return Result.err(batch.error);
  }
  return Result.ok(prepared);
};

/** `personOrder` is the lowest number a value was sent under as a person, if it
 *  ever was: numbers only grow, so it tells whom the thread knew first. */
type EarlierMapping = { personOrder: number | undefined } & (
  | { type: "named"; label: string | undefined; placeholder: string }
  | { type: "unnamed"; label: string }
);

/** The label the detector gives people's names. */
const PERSON_LABEL = "PERSON";

const PLACEHOLDER_TOKEN_SPLIT = /(\[[A-Z][A-Z0-9_]*_[1-9]\d*\])/u;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * The placeholder each value mapped earlier on this boundary (this request's
 * batches, then the thread's stored turns) is sent under. A placeholder that
 * also appears literally in the source is only reused once it has an alias,
 * the same rule `findExistingPlaceholder` applies to new redactions; until
 * then its value is listed with the label it gets a new number under.
 */
const earlierMappingsByOriginal = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  batchRedactionMap: ReadonlyMap<string, string>,
): Map<string, EarlierMapping> => {
  const byOriginal = new Map<string, EarlierMapping>();
  for (const [placeholder, original] of [
    ...batchRedactionMap,
    ...boundary.redactionMap,
    ...boundary.historicalRedactionMap,
  ]) {
    if (!HAS_LETTER_OR_DIGIT.test(original)) {
      continue;
    }
    const parsed = parseIndexedPlaceholder(placeholder);
    const earlier = byOriginal.get(original);
    let personOrder = earlier?.personOrder;
    if (parsed?.label === PERSON_LABEL) {
      personOrder = Math.min(personOrder ?? parsed.index, parsed.index);
    }
    if (earlier !== undefined) {
      earlier.personOrder = personOrder;
    }
    if (earlier?.type === "named") {
      continue;
    }
    if (
      !boundary.sourcePlaceholders.has(placeholder) ||
      literalAliasOf(boundary, placeholder) !== undefined
    ) {
      byOriginal.set(original, {
        type: "named",
        label: parsed?.label,
        personOrder,
        placeholder,
      });
    } else if (parsed !== null && earlier === undefined) {
      byOriginal.set(original, {
        type: "unnamed",
        label: parsed.label,
        personOrder,
      });
    }
  }
  return byOriginal;
};

/** What each boundary last looked for, since most batches know no more. A
 *  boundary serves one request, and so do the words read into it. */
const knownValuesByBoundary = new WeakMap<
  object,
  { known: KnownValues; values: ReadonlyMap<string, KnownValue> }
>();

const knownValuesOfBoundary = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  byOriginal: ReadonlyMap<string, EarlierMapping>,
): KnownValues => {
  const values = new Map<string, KnownValue>();
  for (const [value, { personOrder }] of byOriginal) {
    values.set(value, {
      order: personOrder ?? 0,
      type: personOrder === undefined ? "other" : "person",
      value,
    });
  }
  const last = knownValuesByBoundary.get(boundary);
  // The maps list the same values in another order from batch to batch.
  if (
    last?.values.size === values.size &&
    [...values.values()].every(({ order, type, value }) => {
      const earlier = last.values.get(value);
      return earlier?.type === type && earlier.order === order;
    })
  ) {
    return last.known;
  }
  const known = knownValuesOf([...values.values()]);
  knownValuesByBoundary.set(boundary, { known, values });
  return known;
};

/**
 * Replace every whole-word occurrence of a value mapped earlier with the
 * placeholder it was sent under, outside existing placeholder tokens. The
 * detector decides per batch; this keeps a value it recognised once from
 * reaching the provider in a later batch where it was not recognised again.
 * The ids of records follow the fields, in one list.
 */
const applyEarlierMappings = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  {
    batchRedactionMap,
    fields,
    recordIds,
  }: {
    batchRedactionMap: ReadonlyMap<string, string>;
    fields: readonly string[];
    recordIds: readonly string[];
  },
): { fields: string[]; used: Map<string, string> } => {
  const byOriginal = earlierMappingsByOriginal(boundary, batchRedactionMap);
  const used = new Map<string, string>();
  if (byOriginal.size === 0) {
    return { fields: [...fields, ...recordIds], used };
  }
  // A spelling that shares no placeholder has one of its own, so it is
  // restored as it was written.
  const bySpelling = new Map<
    string,
    { original: string; placeholder: string }
  >();
  const labelByKey = new Map<string, string>();
  const knownKeys = new Set<string>();
  for (const [original, mapping] of byOriginal) {
    const spelling = sharedSpellingOf(original);
    if (mapping.type === "named" && !bySpelling.has(spelling)) {
      bySpelling.set(spelling, { original, placeholder: mapping.placeholder });
    }
    const key = valueKey(original);
    knownKeys.add(key);
    if (mapping.label !== undefined && !labelByKey.has(key)) {
      labelByKey.set(key, mapping.label);
    }
  }
  const placeholderOf = (written: string): string => {
    const mapping = byOriginal.get(written);
    if (mapping?.type === "named") {
      used.set(mapping.placeholder, written);
      return mapping.placeholder;
    }
    const spelling = sharedSpellingOf(written);
    const shared = bySpelling.get(spelling);
    if (shared !== undefined) {
      used.set(shared.placeholder, shared.original);
      return shared.placeholder;
    }
    const label =
      mapping?.label ?? labelByKey.get(valueKey(written)) ?? PERSON_LABEL;
    const placeholder = allocatePlaceholder(boundary, {
      batch: batchRedactionMap,
      label,
    });
    byOriginal.set(written, {
      type: "named",
      label,
      personOrder: mapping?.personOrder,
      placeholder,
    });
    bySpelling.set(spelling, { original: written, placeholder });
    used.set(placeholder, written);
    return placeholder;
  };
  const replaceKnown = (segment: string, known: KnownValues): string => {
    let replaced = "";
    let from = 0;
    for (const { end, start } of knownValueRangesIn(segment, known)) {
      replaced += segment.slice(from, start);
      replaced += placeholderOf(segment.slice(start, end));
      from = end;
    }
    return replaced + segment.slice(from);
  };
  const replaceInFields = (): string[] => {
    const known = knownValuesOfBoundary(boundary, byOriginal);
    return fields.map((field) =>
      field
        .split(PLACEHOLDER_TOKEN_SPLIT)
        .map((segment, index) =>
          // Odd indices are the captured placeholder tokens.
          index % 2 === 1 ? segment : replaceKnown(segment, known),
        )
        .join(""),
    );
  };
  return {
    fields: [
      // Ids are looked up whole: a batch of them alone searches for nothing.
      ...(fields.length === 0 ? [] : replaceInFields()),
      // An id is one value: a known one, or none, whatever its groups spell.
      ...recordIds.map((id) =>
        knownKeys.has(valueKey(id)) ? placeholderOf(id) : id,
      ),
    ],
    used,
  };
};

/** A boundary serves one request, which reads its lists once. */
const listedIdsByBoundary = new WeakMap<object, ReadonlySet<string>>();

/** The ids the organization or the matter lists as always hidden, by key. */
const listedIdsOf = async (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
): Promise<Result<ReadonlySet<string>, BoundaryRefusal>> =>
  await Result.tryPromise({
    try: async () => {
      const read = listedIdsByBoundary.get(boundary);
      if (read !== undefined) {
        return read;
      }
      const listedIds = new Set(
        (await boundary.gazetteerEntries)
          .flatMap(({ canonical, variants }) => [canonical, ...variants])
          .map((term) => valueKey(term.trim()))
          .filter((key) => isUuid(key)),
      );
      listedIdsByBoundary.set(boundary, listedIds);
      return listedIds;
    },
    catch: (cause) => anonymizationFailure("pipeline_error", cause),
  });

type RecordIdOptions = {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  listedIds: ReadonlySet<string>;
  text: string;
};

/** A uuid names a record, not a person, whatever it is called, unless the
 *  boundary or a list of always hidden terms names it. Any other id is text:
 *  its shape does not tell it from a name. */
const isRecordId = ({ boundary, listedIds, text }: RecordIdOptions): boolean =>
  isUuid(text) &&
  !listedIds.has(valueKey(text)) &&
  boundarySensitiveSurfaces(boundary, text).length === 0;

/** The position of `text` in `indexes`, which gets it at its end if new. */
const indexIn = (indexes: Map<string, number>, text: string): number => {
  const index = indexes.get(text) ?? indexes.size;
  indexes.set(text, index);
  return index;
};

type BatchFields = {
  /** What the detector reads. */
  detected: string[];
  /** The ids of records, which only the thread's known values are looked up
   *  in: a text of the same batch may have made one known. */
  recordIds: string[];
  /** Which field each replacement reads, the ids counted behind the rest. */
  indexes: number[];
};

/**
 * The fields of `replacements`. The keys follow the values, and they and the
 * ids are read once each: rows repeat them, and short fields between the
 * values would only split their text.
 */
const batchFieldsOf = ({
  boundary,
  listedIds,
  replacements,
}: Omit<RecordIdOptions, "text"> & {
  replacements: readonly TextReplacement[];
}): BatchFields => {
  const values: string[] = [];
  const keys = new Map<string, number>();
  const recordIds = new Map<string, number>();
  const places = replacements.map(({ text, type }) => {
    if (isRecordId({ boundary, listedIds, text })) {
      return { index: indexIn(recordIds, text), of: "recordIds" } as const;
    }
    return type === "replace-key"
      ? ({ index: indexIn(keys, text), of: "keys" } as const)
      : ({ index: values.push(text) - 1, of: "values" } as const);
  });
  const offsets = {
    values: 0,
    keys: values.length,
    recordIds: values.length + keys.size,
  };
  return {
    detected: [...values, ...keys.keys()],
    recordIds: [...recordIds.keys()],
    indexes: places.map(({ index, of }) => offsets[of] + index),
  };
};

type TextBatchOptions = {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  returnedIn?: BatchWriter["returnedIn"];
  sourceAlreadyEncoded?: boolean;
  steps: readonly BatchStep[];
};

const prepareTextBatchForThirdParty = async ({
  returnedIn,
  steps,
  ...options
}: TextBatchOptions): Promise<Result<void, BoundaryRefusal>> => {
  const read = await readReplacements({
    ...options,
    replacements: steps.filter((step) => step.type !== "finish"),
  });
  if (Result.isError(read)) {
    return Result.err(read.error);
  }
  const write = () => {
    const replaced = read.value.replace();
    if (Result.isError(replaced)) {
      return replaced;
    }
    for (const step of steps) {
      if (step.type === "finish") {
        step.finish();
      }
    }
    return replaced;
  };
  return await inPlaceholderTurn(options.boundary, { returnedIn, write });
};

/** Reads the texts of `replacements`; what comes back puts them in their
 *  places, under the names the boundary has by then. */
const readReplacements = async ({
  boundary,
  sourceAlreadyEncoded = false,
  replacements,
}: Omit<TextBatchOptions, "steps"> & {
  replacements: readonly TextReplacement[];
}): Promise<
  Result<{ replace: () => Result<void, BoundaryRefusal> }, BoundaryRefusal>
> => {
  const listedIds = await listedIdsOf(boundary);
  if (Result.isError(listedIds)) {
    return Result.err(listedIds.error);
  }
  const { detected, indexes, recordIds } = batchFieldsOf({
    boundary,
    listedIds: listedIds.value,
    replacements,
  });
  const isRead = detected.some((field) => field.length > 0);
  if (!isRead && recordIds.length === 0) {
    return Result.ok({ replace: () => Result.ok(undefined) });
  }

  reserveSourcePlaceholders(boundary, detected);
  const read = isRead
    ? await anonymizeBoundaryFields({
        boundary,
        encodedFields: sourceAlreadyEncoded
          ? detected
          : detected.map((field) =>
              encodeLateLiteralPlaceholders(boundary, field),
            ),
        sourceFields: detected,
      })
    : Result.ok({
        name: () =>
          Result.ok({
            entityCount: 0,
            fields: detected,
            redactionMap: new Map<string, string>(),
          }),
      });
  return read.map(({ name }) => ({
    replace: () =>
      name().andThen((rewritten) =>
        replaceTexts({ boundary, indexes, recordIds, replacements, rewritten }),
      ),
  }));
};

type ReplaceTextsOptions = Pick<BatchFields, "indexes" | "recordIds"> & {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  replacements: readonly TextReplacement[];
  rewritten: AnonymizedTextFieldsResult;
};

const replaceTexts = ({
  boundary,
  indexes,
  recordIds,
  replacements,
  rewritten,
}: ReplaceTextsOptions): Result<void, BoundaryRefusal> => {
  const forced = applyEarlierMappings(boundary, {
    batchRedactionMap: rewritten.redactionMap,
    fields: rewritten.fields,
    recordIds,
  });
  const restoredFieldOf = (index: number): string =>
    forced.fields[indexes[index] ?? panic("Missing field of a replacement")] ??
    "";

  const withLiterals = mappedValuesReplacer(boundary.literalPlaceholderAliases);
  for (const [index, replacement] of replacements.entries()) {
    if (
      replacement.type === "reject-if-changed" &&
      withLiterals(restoredFieldOf(index)) !== replacement.text
    ) {
      return Result.err(
        refuseAnonymizedCrossing({
          message: replacement.message,
          code: replacement.code,
          reason: "field_boundary",
          site: "text_batch",
          status: 422,
        }),
      );
    }
  }

  addRedactions(boundary, rewritten.redactionMap);
  addRedactions(boundary, forced.used);
  for (const [index, replacement] of replacements.entries()) {
    if (replacement.type !== "reject-if-changed") {
      replacement.apply(restoredFieldOf(index));
    }
  }

  return Result.ok(undefined);
};

const queueTextReplacement = (
  steps: BatchStep[],
  text: string,
  apply: (value: string) => void,
) => {
  if (text.length === 0) {
    return;
  }

  steps.push({ type: "replace", text, apply });
};

const queueOpaqueTextCheck = ({
  code,
  message,
  steps,
  text,
}: {
  code: ChatTransportErrorCode;
  message: string;
  steps: BatchStep[];
  text: string;
}) => {
  if (text.length === 0) {
    return;
  }

  steps.push({ type: "reject-if-changed", text, code, message });
};

const checkConnectorToolName = async ({
  boundary,
  name,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  name: string;
}): Promise<Result<void, BoundaryRefusal>> => {
  const steps: BatchStep[] = [];
  queueOpaqueTextCheck({
    code: CHAT_TRANSPORT_ERROR_CODE.connectorToolNameRefusal,
    message:
      "MCP tool names that contain sensitive data cannot cross an anonymized third-party boundary.",
    steps,
    text: name,
  });
  return await prepareTextBatchForThirdParty({ boundary, steps });
};

const anonymizePlainTextFile = ({
  part,
  steps,
}: {
  part: ChatAttachmentPart;
  steps: BatchStep[];
}): Result<ChatMessage["parts"][number], BoundaryRefusal> => {
  if (getChatAttachmentMimeType(part) !== PLAIN_TEXT_MIME_TYPE) {
    return Result.err(
      refuseAnonymizedCrossing({
        message:
          "Cannot send this attachment to the AI in anonymized mode because stella cannot extract and anonymize it safely.",
        code: CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
        reason: "unsupported_content",
        site: "attachment",
        status: 422,
      }),
    );
  }

  const parsed = parseDataUrl({
    expectedMimeType: PLAIN_TEXT_MIME_TYPE,
    maxBytes: CHAT_MAX_FILE_BYTES,
    url: getChatAttachmentUrl(part),
  });

  if (Result.isError(parsed)) {
    return Result.err(
      refuseAnonymizedCrossing({
        cause: parsed.error,
        message:
          "Cannot send this attachment to the AI in anonymized mode because stella cannot read it as text.",
        code: CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
        reason: "unsupported_content",
        site: "attachment",
        status: 422,
      }),
    );
  }

  const { text } = decodeDeclared(parsed.value.bytes, {
    contentType: parsed.value.mimeType,
  });
  let anonymizedText = text;
  let filename = getChatAttachmentFilename(part);

  const prepared = createChatAttachmentPart({
    filename,
    mimeType: PLAIN_TEXT_MIME_TYPE,
    url: toDataUrl(Buffer.from(anonymizedText, "utf-8"), PLAIN_TEXT_MIME_TYPE),
  });

  queueTextReplacement(steps, text, (value) => {
    anonymizedText = value;
    prepared.source = {
      ...prepared.source,
      value: toDataUrl(
        Buffer.from(anonymizedText, "utf-8"),
        PLAIN_TEXT_MIME_TYPE,
      ),
    };
  });

  if (filename) {
    queueTextReplacement(steps, filename, (value) => {
      filename = value;
      prepared.metadata = { ...prepared.metadata, filename };
    });
  }

  return Result.ok(prepared);
};

const preparePartForThirdParty = ({
  boundary,
  part,
  steps,
  toolOfCall,
}: {
  boundary: ChatThirdPartyBoundary;
  part: ChatMessage["parts"][number];
  steps: BatchStep[];
  toolOfCall: (callId: string) => ChatTool | undefined;
}): Result<ChatMessage["parts"][number], BoundaryRefusal> => {
  if (boundary.type === "raw") {
    return Result.ok(part);
  }

  // Every stored part type decides how it crosses the anonymized boundary. A
  // new part type fails typecheck here, and an unknown one at runtime stops
  // the request rather than being sent as stored.
  switch (part.type) {
    case "text":
    case "thinking": {
      const prepared = { ...part };
      queueTextReplacement(steps, part.content, (value) => {
        prepared.content = value;
      });
      return Result.ok(prepared);
    }
    case "image":
    case "document":
      return isChatAttachmentPart(part)
        ? anonymizePlainTextFile({ part, steps })
        : refuseUnpreparedPart(part.type);
    case "tool-call":
    case "tool-result":
      return anonymizeToolPart({
        boundary,
        part,
        steps,
        tool: toolOfCall(part.type === "tool-call" ? part.id : part.toolCallId),
      });
    case "structured-output":
      return anonymizeStructuredOutputPart({ boundary, part, steps });
    // Presentation-only parts are removed before preparation; one that still
    // arrives here is refused instead of sent as stored.
    case "audio":
    case "video":
    case "ui-resource":
    case "subagent":
    case "activity":
      return refuseUnpreparedPart(part.type);
    default:
      part satisfies never;
      return panic(
        `Unhandled stored part type: ${String(Reflect.get(part, "type"))}`,
      );
  }
};

const refuseUnpreparedPart = (
  partType: string,
): Result<never, BoundaryRefusal> =>
  Result.err(
    refuseAnonymizedCrossing({
      message: `Cannot send a stored ${partType} part to the AI in anonymized mode.`,
      code: CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal,
      reason: "unsupported_content",
      site: "stored_part",
      status: 422,
    }),
  );

type StructuredOutputPart = Extract<
  ChatMessage["parts"][number],
  { type: "structured-output" }
>;

const stringifyPreparedJson = (value: unknown): string => {
  const serialized: unknown = JSON.stringify(value);
  return typeof serialized === "string"
    ? serialized
    : panic("Prepared structured output is not JSON-serializable");
};

/**
 * A structured output replays to the model as its `raw` JSON text, and
 * adapters may read the typed fields beside it. Every text-bearing field is
 * prepared: `raw` as JSON when it parses (a streaming buffer as text), the
 * parsed `data` and `partial` values like tool payloads, and `reasoning` and
 * `errorMessage` as text.
 */
const anonymizeStructuredOutputPart = ({
  boundary,
  part,
  steps,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  part: StructuredOutputPart;
  steps: BatchStep[];
}): Result<StructuredOutputPart, BoundaryRefusal> =>
  Result.gen(function* () {
    const prepared: StructuredOutputPart = { ...part };

    const raw = parseToolResultContent(part.raw);
    switch (raw.type) {
      case "json": {
        yield* queueUnknownStrings({
          finish: (value) => {
            prepared.raw = stringifyPreparedJson(value);
          },
          boundary,
          places: [],
          steps,
          value: raw.value,
        });
        break;
      }
      case "text":
        queueTextReplacement(steps, part.raw, (value) => {
          prepared.raw = value;
        });
        break;
      default:
        raw satisfies never;
        return panic(`Unhandled structured output raw: ${String(raw)}`);
    }

    if (part.data !== undefined) {
      yield* queueUnknownStrings({
        finish: (value) => {
          prepared.data = value;
        },
        boundary,
        places: [],
        steps,
        value: part.data,
      });
    }

    if (part.partial !== undefined) {
      yield* queueUnknownStrings({
        finish: (value) => {
          prepared.partial = value;
        },
        boundary,
        places: [],
        steps,
        value: part.partial,
      });
    }

    if (part.reasoning !== undefined) {
      queueTextReplacement(steps, part.reasoning, (value) => {
        prepared.reasoning = value;
      });
    }

    if (part.errorMessage !== undefined) {
      queueTextReplacement(steps, part.errorMessage, (value) => {
        prepared.errorMessage = value;
      });
    }

    return Result.ok(prepared);
  });

const toProviderVisibleMessage = (
  message: ChatMessage,
  parts: ChatMessage["parts"] = message.parts,
): ChatMessage => {
  const visible: ChatMessage = {
    id: message.id,
    role: message.role,
    parts,
    ...(message.createdAt === undefined
      ? {}
      : { createdAt: message.createdAt }),
  };
  return visible;
};

const removeProviderInvisibleParts = (
  messages: ChatMessage[],
): ChatMessage[] => {
  const visibleMessages: ChatMessage[] = [];

  for (const message of messages) {
    const parts: ChatMessage["parts"] = [];
    for (const part of message.parts) {
      if (isAnswerFilePart(message.role, part)) {
        continue;
      }
      if (isProviderVisibleChatPart(part)) {
        parts.push(part);
      }
    }
    if (parts.length === 0) {
      continue;
    }

    visibleMessages.push(toProviderVisibleMessage(message, parts));
  }

  return visibleMessages;
};

/**
 * Remove the stored calls and results of tools chat offers only in raw mode.
 * A thread that switched to anonymized mode would otherwise replay output the
 * anonymized boundary cannot prepare faithfully.
 */
const removeRawModeOnlyToolParts = (messages: ChatMessage[]): ChatMessage[] => {
  const removedCallIds = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool-call" && isRawModeOnlyChatTool(part.name)) {
        removedCallIds.add(part.id);
      }
    }
  }

  const kept: ChatMessage[] = [];
  for (const message of messages) {
    const parts = message.parts.filter(
      (part) =>
        !(
          (part.type === "tool-call" && removedCallIds.has(part.id)) ||
          (part.type === "tool-result" &&
            (removedCallIds.has(part.toolCallId) ||
              (part.name !== undefined && isRawModeOnlyChatTool(part.name))))
        ),
    );
    if (parts.length > 0) {
      kept.push(toProviderVisibleMessage(message, parts));
    }
  }
  return kept;
};

/** `messages` with only the parts the boundary's provider may read back, each
 *  still as stored. */
const providerVisibleMessagesOf = (
  boundary: ChatThirdPartyBoundary,
  messages: ChatMessage[],
): ChatMessage[] => {
  const modelVisibleMessages = removeProviderInvisibleParts(messages);
  return boundary.type === "raw"
    ? modelVisibleMessages
    : removeRawModeOnlyToolParts(modelVisibleMessages);
};

type WithContinuedMessagePartsOptions = {
  boundary: ChatThirdPartyBoundary;
  /** The message the turn continues, as `messages` holds it. */
  continuedMessageId: string | undefined;
  /** The turn's messages as it was accepted with them. */
  messages: readonly ChatMessage[];
  /** `sendable` as `prepareMessagesForThirdParty` left them. */
  prepared: ChatMessage[];
  /** What of `messages` was prepared, each part the very one `messages`
   *  holds. */
  sendable: readonly ChatMessage[];
};

/**
 * The prepared messages, with every part the provider never reads back in the
 * message the turn continues, at its stored place: a sub-agent's run, an
 * app's page, a file the answer handed over, a call nobody answered. A
 * message with no other part is put back whole, where it stood. A continuation
 * adds to that message, so what the turn shows and stores starts from all of
 * it. Never for a provider: the parts put back are not prepared for one.
 */
export const withContinuedMessageParts = ({
  boundary,
  continuedMessageId,
  messages,
  prepared,
  sendable,
}: WithContinuedMessagePartsOptions): ChatMessage[] => {
  const continued = messages.find(({ id }) => id === continuedMessageId);
  if (continued === undefined) {
    return prepared;
  }
  if (prepared.every(({ id }) => id !== continued.id)) {
    const earlierIds = new Set(
      messages.slice(0, messages.indexOf(continued)).map(({ id }) => id),
    );
    return prepared.toSpliced(
      prepared.findLastIndex(({ id }) => earlierIds.has(id)) + 1,
      0,
      continued,
    );
  }
  const sent = new Set(
    providerVisibleMessagesOf(
      boundary,
      sendable.filter(({ id }) => id === continued.id),
    ).flatMap(({ parts }) => parts),
  );
  return prepared.map((message) => {
    if (message.id !== continued.id) {
      return message;
    }
    const preparedParts = message.parts.values();
    const parts = continued.parts.map((part) =>
      sent.has(part)
        ? (preparedParts.next().value ??
          panic("Preparing a message for a provider lost one of its parts"))
        : part,
    );
    return { ...message, parts };
  });
};

export const prepareMessagesForThirdParty = async ({
  boundary,
  messages,
  tools,
}: {
  boundary: ChatThirdPartyBoundary;
  messages: ChatMessage[];
  /** The tools whose stored calls keep the field names they declare. */
  tools: ChatToolMap;
}): Promise<Result<ChatMessage[], BoundaryRefusal>> => {
  const providerVisibleMessages = providerVisibleMessagesOf(boundary, messages);

  if (boundary.type === "raw") {
    return Result.ok(providerVisibleMessages);
  }

  reserveThirdPartyBoundarySourcePlaceholders({
    boundary,
    messages: providerVisibleMessages,
  });

  const calledTools = new Map<string, ChatTool | undefined>();
  for (const { parts } of providerVisibleMessages) {
    for (const part of parts) {
      if (part.type === "tool-call") {
        calledTools.set(part.id, tools[part.name]);
      }
    }
  }

  return await Result.gen(async function* () {
    const prepared: ChatMessage[] = [];
    const steps: BatchStep[] = [];

    for (const message of providerVisibleMessages) {
      const parts: ChatMessage["parts"] = [];

      for (const part of message.parts) {
        parts.push(
          yield* preparePartForThirdParty({
            boundary,
            part,
            steps,
            toolOfCall: (callId) => calledTools.get(callId),
          }),
        );
      }

      prepared.push({ ...message, parts });
    }

    yield* Result.await(prepareTextBatchForThirdParty({ boundary, steps }));

    return Result.ok(prepared);
  });
};

/** One property of a prepared object: the key it was read under, and what it
 *  is sent as. */
type PreparedEntry = { key: string; source: string; value: unknown };

/** Give `target` the property `key`, which can be any text: assigning
 *  `__proto__` would replace the object's prototype instead. */
const setOwnProperty = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
};

/**
 * Write every entry into `output`, in order. Keys the anonymizer gives one
 * placeholder stay apart: only the one it restores to keeps it, and each other
 * is sent under a placeholder of its own.
 */
const writeEntries = ({
  boundary,
  entries,
  output,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  entries: readonly PreparedEntry[];
  output: object;
}): void => {
  for (const key of Object.keys(output)) {
    Reflect.deleteProperty(output, key);
  }
  const times = new Map<string, number>();
  for (const { key } of entries) {
    times.set(key, (times.get(key) ?? 0) + 1);
  }
  // Read before any of them takes a placeholder of its own.
  const renamed = new Set(
    entries.filter(
      ({ key, source }) =>
        times.get(key) !== 1 &&
        deanonymizeFromBoundary({ boundary, text: key }) !== source,
    ),
  );
  for (const entry of entries) {
    if (renamed.has(entry)) {
      entry.key = ownPlaceholder({ boundary, entry, taken: times });
    }
    setOwnProperty(output, entry.key, entry.value);
  }
};

/** The placeholder that names exactly the key `source`. */
const ownPlaceholder = ({
  boundary,
  entry: { key, source },
  taken,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  entry: PreparedEntry;
  /** The keys the object's entries are already sent under. */
  taken: ReadonlyMap<string, unknown>;
}): string => {
  const shared = INDEXED_PLACEHOLDER_ANYWHERE.exec(key)?.at(0) ?? "";
  const label = parseIndexedPlaceholder(shared)?.label ?? KEY_LABEL;
  const existing = findExistingPlaceholder(boundary, label, source);
  const placeholder =
    existing?.original !== source || taken.has(existing.placeholder)
      ? allocatePlaceholder(boundary, { batch: taken, label })
      : existing.placeholder;
  addRedactions(boundary, [[placeholder, source]]);
  return placeholder;
};

/** Labels a key's own placeholder when the key it repeats holds none. */
const KEY_LABEL = "KEY";

type UnknownStringsOptions = {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  encodeClaimedPlaceholders?: boolean | undefined;
  /** Collects every object entry, which names what its key is sent as once
   *  the steps are applied. */
  entries?: PreparedEntry[] | undefined;
  /** The declared schemas `value` is read against; empty when it has none. */
  places: readonly SchemaPlace[];
  steps: BatchStep[];
  value: unknown;
};

/** Prepares every text of `value` in place, and answers the value. */
const anonymizeUnknownStrings = ({
  boundary,
  encodeClaimedPlaceholders = false,
  entries: preparedEntries,
  places,
  setText,
  steps,
  value,
}: UnknownStringsOptions & {
  /** Puts the text `value` is, if it is one, in its place. */
  setText: (text: string) => void;
}): Result<unknown, BoundaryRefusal> => {
  if (typeof value === "string") {
    const sourceValue = encodeClaimedPlaceholders
      ? encodeLateLiteralPlaceholders(boundary, value)
      : value;
    queueTextReplacement(steps, sourceValue, setText);
    return Result.ok(sourceValue);
  }

  if (Array.isArray(value)) {
    return Result.gen(function* () {
      const output: unknown[] = [];

      for (let index = 0; index < value.length; index += 1) {
        const item: unknown = value.at(index);
        output[index] = yield* anonymizeUnknownStrings({
          setText: (text) => {
            output[index] = text;
          },
          boundary,
          encodeClaimedPlaceholders,
          entries: preparedEntries,
          places: itemsAt(places, index),
          steps,
          value: item,
        });
      }

      return Result.ok(output);
    });
  }

  if (typeof value !== "object" || value === null) {
    return Result.ok(value);
  }

  return Result.gen(function* () {
    const output = {};
    const entries: PreparedEntry[] = [];

    for (const [nestedKey, nestedValue] of Object.entries(value)) {
      const property = propertyAt(places, nestedKey);
      const entry: PreparedEntry = {
        key:
          encodeClaimedPlaceholders && !property.declared
            ? encodeLateLiteralPlaceholders(boundary, nestedKey)
            : nestedKey,
        source: nestedKey,
        value: undefined,
      };
      entries.push(entry);
      preparedEntries?.push(entry);
      if (!property.declared && nestedKey.length > 0) {
        steps.push({
          type: "replace-key",
          text: entry.key,
          apply: (next) => {
            entry.key = next;
          },
        });
      }
      entry.value = yield* anonymizeUnknownStrings({
        setText: (text) => {
          entry.value = text;
        },
        boundary,
        encodeClaimedPlaceholders,
        entries: preparedEntries,
        places: property.places,
        steps,
        value: nestedValue,
      });
    }

    steps.push({
      type: "finish",
      finish: () => {
        writeEntries({ boundary, entries, output });
      },
    });
    return Result.ok(output);
  });
};

/** Queues every text of `value`, and gives `finish` the prepared value once
 *  they are all in their places. */
const queueUnknownStrings = ({
  finish,
  ...options
}: UnknownStringsOptions & {
  finish: (value: unknown) => void;
}): Result<void, BoundaryRefusal> => {
  let prepared: unknown;
  const queued = anonymizeUnknownStrings({
    ...options,
    setText: (text) => {
      prepared = text;
    },
  });
  if (Result.isError(queued)) {
    return Result.err(queued.error);
  }
  prepared = queued.value;
  options.steps.push({
    type: "finish",
    finish: () => {
      finish(prepared);
    },
  });
  return Result.ok(undefined);
};

/**
 * Prepare an arbitrary application value for a third-party model boundary.
 * Every user-bearing string is anonymized in one batch, object keys included.
 * The field names its schema declares stay, and so does a uuid no placeholder
 * stands for.
 */
export const prepareUnknownForThirdParty = async ({
  boundary,
  encodeClaimedPlaceholders = false,
  entries,
  places = [],
  value,
}: {
  boundary: ChatThirdPartyBoundary;
  encodeClaimedPlaceholders?: boolean;
  /** Collects every object entry with the key it is sent under. */
  entries?: PreparedEntry[] | undefined;
  /** The schemas that declare the value's field names, if any do. */
  places?: readonly SchemaPlace[] | undefined;
  value: unknown;
}): Promise<Result<unknown, BoundaryRefusal>> => {
  const prepared = await prepareValuesForThirdParty({
    boundary,
    encodeClaimedPlaceholders,
    entries,
    values: [{ places, value }],
  });
  return prepared.map((values) => values.at(0));
};

/** Prepare several values in one batch, each read against its own schemas. */
export const prepareValuesForThirdParty = async ({
  boundary,
  encodeClaimedPlaceholders = false,
  entries,
  values,
}: {
  boundary: ChatThirdPartyBoundary;
  encodeClaimedPlaceholders?: boolean;
  entries?: PreparedEntry[] | undefined;
  values: readonly { places: readonly SchemaPlace[]; value: unknown }[];
}): Promise<Result<unknown[], BoundaryRefusal>> => {
  const prepared = values.map(({ value }) => value);
  if (boundary.type === "raw") {
    return Result.ok(prepared);
  }

  reservePlaceholdersWithin(boundary, prepared);

  const steps: BatchStep[] = [];
  for (const [index, { places, value }] of values.entries()) {
    const anonymized = queueUnknownStrings({
      finish: (next) => {
        prepared[index] = next;
      },
      boundary,
      encodeClaimedPlaceholders,
      entries,
      places,
      steps,
      value,
    });
    if (Result.isError(anonymized)) {
      return Result.err(anonymized.error);
    }
  }

  const anonymizedBatch = await prepareTextBatchForThirdParty({
    boundary,
    sourceAlreadyEncoded: encodeClaimedPlaceholders,
    steps,
  });
  if (Result.isError(anonymizedBatch)) {
    return Result.err(anonymizedBatch.error);
  }
  return Result.ok(prepared);
};

/** Per schema, since a turn reads the same tools' many times over. */
const placesBySchema = new WeakMap<object, readonly SchemaPlace[]>();

/** Where a value `schema` describes starts being read. */
export const declaredPlacesOf = (
  schema: ToolSchemaInput | undefined,
): readonly SchemaPlace[] => {
  if (schema === undefined) {
    return [];
  }
  const known = placesBySchema.get(schema);
  if (known !== undefined) {
    return known;
  }
  const root = convertSchemaToJsonSchema(schema);
  const places = isRecord(root) ? [{ root, schema: root }] : [];
  placesBySchema.set(schema, places);
  return places;
};

/** The schemas whose field names stay as they are. A connector writes its own
 *  schemas, which are prepared as data, so its calls are too. */
export const declaredSchemasOf = (
  tool: ChatTool | undefined,
): Pick<ChatTool, "inputSchema" | "outputSchema"> =>
  tool === undefined || externalMcpConnectorSlugOf(tool.name) !== null
    ? {}
    : tool;

type ToolLikePart = Extract<ChatMessage["parts"][number], { state: string }>;
type ToolResultPart = Extract<
  ChatMessage["parts"][number],
  { type: "tool-result" }
>;
const anonymizeToolPart = ({
  boundary,
  part,
  steps,
  tool,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  part: ToolLikePart;
  steps: BatchStep[];
  /** The tool called, when this turn offers it. */
  tool: ChatTool | undefined;
}): Result<ToolLikePart, BoundaryRefusal> =>
  Result.gen(function* () {
    const prepared: ToolLikePart = { ...part };
    const declared = declaredSchemasOf(tool);

    if (part.type === "tool-call") {
      const parsedArguments = safeParseToolArguments(part.arguments);
      yield* queueUnknownStrings({
        finish: (value) => {
          Reflect.set(prepared, "arguments", safeStringifyToolArguments(value));
        },
        boundary,
        places: declaredPlacesOf(declared.inputSchema),
        steps,
        value: parsedArguments,
      });
    }

    if (part.type === "tool-result") {
      yield* anonymizeToolResultContent({
        setContent: (value) => {
          Reflect.set(prepared, "content", value);
        },
        boundary,
        content: part.content,
        places: declaredPlacesOf(declared.outputSchema),
        steps,
      });
    }

    if ("input" in part) {
      yield* queueUnknownStrings({
        finish: (value) => {
          Reflect.set(prepared, "input", value);
        },
        boundary,
        places: declaredPlacesOf(declared.inputSchema),
        steps,
        value: part.input,
      });
    }

    if ("output" in part) {
      yield* queueUnknownStrings({
        finish: (value) => {
          Reflect.set(prepared, "output", value);
        },
        boundary,
        places: declaredPlacesOf(declared.outputSchema),
        steps,
        value: part.output,
      });
    }

    const errorText: unknown = Reflect.get(part, "errorText");
    if (typeof errorText === "string" && errorText.length > 0) {
      queueTextReplacement(steps, errorText, (value) => {
        Reflect.set(prepared, "errorText", value);
      });
    }

    const title: unknown = Reflect.get(part, "title");
    if (typeof title === "string" && title.length > 0) {
      queueTextReplacement(steps, title, (value) => {
        Reflect.set(prepared, "title", value);
      });
    }

    const approval: unknown = Reflect.get(part, "approval");
    if (
      typeof approval === "object" &&
      approval !== null &&
      "reason" in approval &&
      typeof approval.reason === "string" &&
      approval.reason
    ) {
      queueTextReplacement(steps, approval.reason, (value) => {
        Reflect.set(prepared, "approval", { ...approval, reason: value });
      });
    }

    return Result.ok(prepared);
  });

const anonymizeToolResultContent = ({
  setContent,
  boundary,
  content,
  places,
  steps,
}: {
  setContent: (value: ToolResultPart["content"]) => void;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  content: ToolResultPart["content"];
  places: readonly SchemaPlace[];
  steps: BatchStep[];
}): Result<void, BoundaryRefusal> => {
  if (typeof content === "string") {
    return anonymizeToolResultTextContent({
      setContent,
      boundary,
      content,
      places,
      steps,
    });
  }

  if (
    content.some((part) => part.type !== "text" && part.source.type === "data")
  ) {
    return Result.err(
      refuseAnonymizedCrossing({
        message:
          "Inline rich-media data cannot cross an anonymized third-party boundary.",
        code: CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal,
        reason: "unsupported_content",
        site: "rich_media",
        status: 422,
      }),
    );
  }

  const prepared = content.map((part) => {
    if (part.type === "text") {
      const preparedPart = { ...part };
      queueTextReplacement(steps, part.content, (value) => {
        preparedPart.content = value;
      });
      return preparedPart;
    }

    queueOpaqueTextCheck({
      code: CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal,
      message:
        "Rich-media URLs that contain sensitive data cannot cross an anonymized third-party boundary.",
      steps,
      text: part.source.value,
    });
    return { ...part, source: { ...part.source } };
  });

  for (const preparedPart of prepared) {
    if (preparedPart.type === "text" || preparedPart.metadata === undefined) {
      continue;
    }
    const metadata = queueUnknownStrings({
      finish: (value) => {
        preparedPart.metadata = value;
      },
      boundary,
      places: [],
      steps,
      value: preparedPart.metadata,
    });
    if (Result.isError(metadata)) {
      return Result.err(metadata.error);
    }
  }

  setContent(prepared);
  return Result.ok(undefined);
};

const anonymizeToolResultTextContent = ({
  setContent,
  boundary,
  content,
  places,
  steps,
}: {
  setContent: (value: string) => void;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  content: string;
  places: readonly SchemaPlace[];
  steps: BatchStep[];
}): Result<void, BoundaryRefusal> => {
  const parsed = parseToolResultContent(content);
  if (parsed.type === "text") {
    queueTextReplacement(steps, content, setContent);
    return Result.ok(undefined);
  }

  return queueUnknownStrings({
    finish: (value) => {
      setContent(safeStringifyToolResultContent({ fallback: content, value }));
    },
    boundary,
    places,
    steps,
    value: parsed.value,
  });
};

type ParsedToolResultContent =
  { type: "json"; value: unknown } | { type: "text"; value: string };

const parseToolResultContent = (content: string): ParsedToolResultContent =>
  Result.try((): ParsedToolResultContent => ({
    type: "json",
    value: JSON.parse(content),
  })).unwrapOr({ type: "text", value: content });

const safeStringifyToolResultContent = ({
  fallback,
  value,
}: {
  fallback: string;
  value: unknown;
}): string => {
  const serialized = Result.try((): unknown => JSON.stringify(value)).unwrapOr(
    fallback,
  );
  return typeof serialized === "string" ? serialized : fallback;
};

const safeParseToolArguments = (argumentsJson: string): unknown =>
  Result.try((): unknown => JSON.parse(argumentsJson)).unwrapOr(argumentsJson);

const safeStringifyToolArguments = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  const serialized = Result.try((): unknown => JSON.stringify(value)).unwrapOr(
    "{}",
  );
  return typeof serialized === "string" ? serialized : "{}";
};

// Stella tools that run on real data (DB queries, mutations, scope-widening
// reads) get the model's placeholders (`[PERSON_1]`) swapped back to the
// originals before they run; otherwise every lookup misses the anonymized
// record. External and public tools keep the placeholder so real names never
// leave Stella. Total over the policy kinds so a new kind must decide.
const DEANONYMIZE_INPUT_BY_POLICY_KIND = {
  [CHAT_TOOL_POLICY_KIND.external]: false,
  [CHAT_TOOL_POLICY_KIND.internal]: true,
  [CHAT_TOOL_POLICY_KIND.mutation]: true,
  [CHAT_TOOL_POLICY_KIND.publicOfficial]: false,
  [CHAT_TOOL_POLICY_KIND.publicUnofficial]: false,
  [CHAT_TOOL_POLICY_KIND.scopeExpansion]: true,
} as const satisfies Record<ChatToolPolicyKind, boolean>;

const anonymizedToolExecutionError = async ({
  boundary,
  error,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  error: unknown;
}): Promise<ChatToolError> => {
  let message = "Tool execution failed";
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  }
  const prepared = await prepareUnknownForThirdParty({
    boundary,
    value: message,
  });
  if (Result.isError(prepared)) {
    throw prepared.error;
  }
  return new ChatToolError({
    kind: ChatToolError.is(error) ? error.kind : "server-defect",
    message:
      typeof prepared.value === "string"
        ? prepared.value
        : "Tool execution failed",
  });
};

export const prepareToolsForThirdParty = ({
  boundary,
  tools,
}: {
  boundary: ChatThirdPartyBoundary;
  tools: ChatToolMap;
}): ChatToolMap => {
  reserveThirdPartyBoundarySourcePlaceholders({ boundary, tools: [tools] });
  const hasExternalTool = Object.values(tools).some(
    (toolDefinition) =>
      toolDefinition !== undefined &&
      getChatToolPolicy(toolDefinition).requiresAnonymization,
  );
  if (boundary.type === "raw" && !hasExternalTool) {
    return tools;
  }

  const wrapped = new Map<string, ChatTool>();

  for (const [key, current] of Object.entries(tools)) {
    if (!current) {
      continue;
    }

    if (!current.execute) {
      wrapped.set(key, current);
      continue;
    }

    const execute = current.execute;
    const policy = getChatToolPolicy(current);
    const deanonymizeInputBeforeExecute =
      DEANONYMIZE_INPUT_BY_POLICY_KIND[policy.kind];
    wrapped.set(key, {
      ...current,
      execute: async (input, context) => {
        if (boundary.type === "raw") {
          if (policy.requiresAnonymization) {
            // The tool runtime reports a failed call by the error its execute
            // function throws.
            throw refuseAnonymizedCrossing({
              message:
                "External chat tools require anonymized mode before stella can call them.",
              code: TOOL_REQUIRES_ANONYMIZATION_CODE,
              reason: "mode_policy",
              site: "external_tool",
              status: 422,
            });
          }
          const outputValue: unknown = await execute(input, context);
          return outputValue;
        }

        let toolInput: unknown = input;
        if (deanonymizeInputBeforeExecute) {
          toolInput = deanonymizeUnknownStringsFromBoundary(
            boundary,
            input,
            "lenient",
          );
        }

        const executed = await Result.tryPromise({
          try: async () => {
            const outputValue: unknown = await execute(toolInput, context);
            return outputValue;
          },
          catch: (error) => error,
        });
        if (Result.isError(executed)) {
          // The thrown error is model-visible tool output. It crosses the
          // same third-party boundary as a successful return value.
          throw await anonymizedToolExecutionError({
            boundary,
            error: executed.error,
          });
        }
        const anonymized = await anonymizeToolOutputForThirdParty({
          boundary,
          outputValue: executed.value,
          places: declaredPlacesOf(declaredSchemasOf(current).outputSchema),
        });
        if (Result.isError(anonymized)) {
          throw anonymized.error;
        }
        return anonymized.value;
      },
    });
  }

  return Object.fromEntries(wrapped);
};

/**
 * The connectors' tools as they cross the boundary, prepared once for the
 * turn. The caller prepares them before the run starts: inside it the MCP
 * source contract can only reject the listing, which would end the turn
 * without the refusal's own code.
 */
export const prepareMcpToolSourceForThirdParty = async <
  Source extends ConnectorToolSource,
>({
  boundary,
  source,
  waitingInputs,
}: {
  boundary: ChatThirdPartyBoundary;
  source: Source;
  waitingInputs: WaitingCallInputs;
}): Promise<Result<PreparedConnectorTools<Source>, BoundaryRefusal>> => {
  if (boundary.type === "raw") {
    return Result.ok({
      calls: new Map(),
      source: {
        ...source,
        tools: async (options: { lazy?: boolean } = {}) =>
          (await source.tools(options)).map((tool) =>
            withAnsweredInput({
              account: calledAccountOf(source.accounts, tool),
              tool,
              waitingInputs,
            }),
          ),
      },
    });
  }

  const calls = new Map<string, ConnectorCall>();
  const prepared = await prepareMcpServerToolsForThirdParty({
    context: {
      accounts: source.accounts,
      boundary,
      calls,
      waitingInputs,
    },
    tools: await source.tools({ lazy: true }),
  });
  return prepared.map((tools) => ({
    calls,
    source: {
      ...source,
      tools: async ({ lazy = true }: { lazy?: boolean } = {}) =>
        await Promise.resolve(lazy ? tools : tools.map(stripLazyToolFlag)),
    },
  }));
};

/** Connector tools with the service each one calls, by the tool's name. */
export type ConnectorToolSource = MCPToolSource & {
  accounts: ReadonlyMap<string, ConnectorAccount>;
};

/** How one connector tool is called across an anonymized boundary. */
export type ConnectorCall = {
  account: ConnectorAccount;
  /** The arguments the service receives for those the model wrote. */
  sentInput: (input: unknown) => Promise<Result<unknown, BoundaryRefusal>>;
};

type PreparedConnectorTools<Source> = {
  /** By the tool's name; empty where the arguments cross as they are. */
  calls: ReadonlyMap<string, ConnectorCall>;
  source: Source;
};

type ConnectorToolContext = {
  accounts: ReadonlyMap<string, ConnectorAccount>;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  /** Filled with every tool that can be called. */
  calls: Map<string, ConnectorCall>;
  waitingInputs: WaitingCallInputs;
};

const calledAccountOf = (
  accounts: ReadonlyMap<string, ConnectorAccount>,
  { name }: AnyServerTool,
): ConnectorAccount =>
  accounts.get(name) ??
  panic("A connector's tool has no account it is called with");

/** Each whole text of `value` that is one placeholder, as `replace` has it. */
const mapWholePlaceholders = (
  value: unknown,
  replace: (placeholder: string) => string,
): unknown => {
  if (typeof value === "string") {
    return parseIndexedPlaceholder(value) === null ? value : replace(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => mapWholePlaceholders(item, replace));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return withRestoredKeys(
    Object.entries(value).map(([key, nested]) => [
      key,
      mapWholePlaceholders(nested, replace),
    ]),
    (key) => key,
  );
};

/**
 * The arguments a service receives: a placeholder that is a whole argument
 * becomes the value this same service returned under it in this chat. Every
 * other one stays, also inside a longer text or a key: the service did not
 * give us what it stands for.
 */
const withReturnedValues = async ({
  account,
  boundary: { keeping },
  input,
}: {
  account: ConnectorAccount;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  input: unknown;
}): Promise<Result<unknown, BoundaryRefusal>> => {
  const asked = new Map<string, { label: string; number: number }>();
  mapWholePlaceholders(input, (placeholder) => {
    const parsed = parseIndexedPlaceholder(placeholder);
    if (
      parsed !== null &&
      asked.size < LIMITS.chatPlaceholderOriginsPerCallMax
    ) {
      asked.set(placeholder, { label: parsed.label, number: parsed.index });
    }
    return placeholder;
  });
  if (keeping.type === "request" || asked.size === 0) {
    return Result.ok(input);
  }
  const read = await keeping.safeDb(
    async (tx) =>
      await readPlaceholderOriginsOnTx({
        account,
        placeholders: [...asked.values()],
        threadId: keeping.threadId,
        tx,
      }),
  );
  if (Result.isError(read)) {
    return Result.err(anonymizationFailure("placeholder_store", read.error));
  }
  const values = new Map(
    read.value.map((origin) => [placeholderNameOf(origin), origin.value]),
  );
  return Result.ok(
    mapWholePlaceholders(
      input,
      (placeholder) => values.get(placeholder) ?? placeholder,
    ),
  );
};

const MCP_PROVIDER_METADATA_FIELDS = [
  "description",
  "inputSchema",
  "outputSchema",
] as const;

const restoreMcpInputSchemaKeys = ({
  restorations,
  value,
}: {
  restorations: ReadonlyMap<string, string>;
  value: unknown;
}): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) =>
      restoreMcpInputSchemaKeys({ restorations, value: item }),
    );
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return withRestoredKeys(
    Object.entries(value).map(([key, nested]) => [
      key,
      restoreMcpInputSchemaKeys({ restorations, value: nested }),
    ]),
    (key) => restorations.get(key) ?? key,
  );
};

const prepareMcpProviderMetadataForThirdParty = async ({
  boundary,
  index = 0,
  inputKeyRestorations,
  prepared,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  index?: number;
  inputKeyRestorations: Map<string, string>;
  prepared: AnyServerTool;
}): Promise<Result<void, BoundaryRefusal>> => {
  const field = MCP_PROVIDER_METADATA_FIELDS.at(index);
  if (field === undefined) {
    return Result.ok(undefined);
  }
  const providerValue: unknown = Reflect.get(prepared, field);
  if (providerValue !== undefined) {
    const entries: PreparedEntry[] = [];
    const preparedMetadata = await prepareUnknownForThirdParty({
      boundary,
      encodeClaimedPlaceholders: true,
      entries,
      value: providerValue,
    });
    if (Result.isError(preparedMetadata)) {
      return Result.err(preparedMetadata.error);
    }
    if (field === "inputSchema") {
      for (const { key, source } of entries) {
        if (key !== source) {
          inputKeyRestorations.set(key, source);
        }
      }
    }
    Reflect.set(prepared, field, preparedMetadata.value);
  }
  return await prepareMcpProviderMetadataForThirdParty({
    boundary,
    index: index + 1,
    inputKeyRestorations,
    prepared,
  });
};

const prepareMcpServerToolsForThirdParty = async ({
  context,
  index = 0,
  prepared = [],
  tools,
}: {
  context: ConnectorToolContext;
  index?: number;
  prepared?: AnyServerTool[];
  tools: AnyServerTool[];
}): Promise<Result<AnyServerTool[], BoundaryRefusal>> => {
  const tool = tools.at(index);
  if (tool === undefined) {
    return Result.ok(prepared);
  }

  const preparedTool = await prepareMcpServerToolForThirdParty(context, tool);
  if (Result.isError(preparedTool)) {
    return Result.err(preparedTool.error);
  }
  prepared.push(preparedTool.value);
  return await prepareMcpServerToolsForThirdParty({
    context,
    index: index + 1,
    prepared,
    tools,
  });
};

/** A call as the tool runtime runs it: it reports a failed one by the error
 *  its execute function throws. */
const throwingFailedCall =
  (
    answerOf: (
      input: unknown,
      context?: ToolExecutionContext,
    ) => Promise<Result<unknown, Error>>,
  ) =>
  async (input: unknown, context?: ToolExecutionContext): Promise<unknown> => {
    const answered = await answerOf(input, context);
    if (Result.isError(answered)) {
      throw answered.error;
    }
    return answered.value;
  };

const prepareMcpServerToolForThirdParty = async (
  { accounts, boundary, calls, waitingInputs }: ConnectorToolContext,
  tool: AnyServerTool,
): Promise<Result<AnyServerTool, BoundaryRefusal>> => {
  reservePlaceholdersWithin(boundary, tool);
  const prepared = { ...tool };
  const providerName: unknown = Reflect.get(prepared, "name");
  if (typeof providerName === "string") {
    const nameCheck = await checkConnectorToolName({
      boundary,
      name: providerName,
    });
    if (Result.isError(nameCheck)) {
      return Result.err(nameCheck.error);
    }
  }
  const inputKeyRestorations = new Map<string, string>();
  const metadata = await prepareMcpProviderMetadataForThirdParty({
    boundary,
    inputKeyRestorations,
    prepared,
  });
  if (Result.isError(metadata)) {
    return Result.err(metadata.error);
  }

  const execute = prepared.execute;
  if (!execute) {
    return Result.ok(prepared);
  }

  const account = calledAccountOf(accounts, tool);
  const call: ConnectorCall = {
    account,
    sentInput: async (input) =>
      await withReturnedValues({
        account,
        boundary,
        input: restoreMcpInputSchemaKeys({
          restorations: inputKeyRestorations,
          value: input,
        }),
      }),
  };
  calls.set(tool.name, call);

  const answerOf = async (input: unknown, context?: ToolExecutionContext) => {
    // A tool that asks runs only once its member allowed what they saw.
    const sent: Result<unknown, BoundaryRefusal | ChatToolError | SafeDbError> =
      prepared.needsApproval === true
        ? await answeredInputOf({
            account,
            asked: { type: "anonymized" },
            toolCallId: context?.toolCallId,
            waitingInputs,
          })
        : await call.sentInput(input);
    if (Result.isError(sent)) {
      return Result.err(sent.error);
    }
    const outputValue: unknown = await execute(sent.value, context);
    return await anonymizeToolOutputForThirdParty({
      account,
      boundary,
      outputValue,
      places: [],
    });
  };

  return Result.ok({
    ...prepared,
    execute: throwingFailedCall(answerOf),
  });
};

/**
 * The arguments an allowed call was shown to send, whatever mode it was asked
 * in. One kept for another service or account is not made; the model may make
 * the call again. One answered before is not made again and may have been done.
 * Where nothing was kept, the member saw what the conversation shows, which
 * only a raw run sends.
 */
const answeredInputOf = async ({
  account: { sourceKey },
  asked,
  toolCallId,
  waitingInputs,
}: {
  account: ConnectorAccount;
  /** The mode the call runs in, raw with what the conversation shows. */
  asked: { type: "anonymized" } | { type: "raw"; input: unknown };
  toolCallId: string | undefined;
  waitingInputs: WaitingCallInputs;
}): Promise<Result<unknown, ChatToolError | SafeDbError>> => {
  const endsAs = <TError extends Error>(
    ended: ApprovedCallStart,
    error: TError,
  ) => {
    if (toolCallId !== undefined) {
      waitingInputs.endings.set(toolCallId, { ended, error: error.message });
    }
    return Result.err(error);
  };
  const taken =
    toolCallId === undefined
      ? Result.ok({ type: "refused" } as const)
      : await waitingInputs.take({ sourceKey, toolCallId });
  if (Result.isError(taken)) {
    return endsAs("not-started", taken.error);
  }
  if (taken.value.type === "kept") {
    return Result.ok(taken.value.input);
  }
  if (taken.value.type === "none" && asked.type === "raw") {
    return Result.ok(asked.input);
  }
  if (taken.value.type === "given-before") {
    return endsAs(
      "may-have-started",
      new ChatToolError({
        kind: "transient",
        message: CHAT_APPROVED_CALL_ENDED_ERROR["may-have-started"],
      }),
    );
  }
  return endsAs(
    "not-started",
    new ChatToolError({
      kind: "transient",
      message:
        "This call was not made: what it would send is no longer what the user allowed. Make the call again if it is still needed.",
    }),
  );
};

/** `tool` in a raw run: a call its member was asked about sends what they
 *  were shown, and every other one its own arguments. */
const withAnsweredInput = ({
  account,
  tool,
  waitingInputs,
}: {
  account: ConnectorAccount;
  tool: AnyServerTool;
  waitingInputs: WaitingCallInputs;
}): AnyServerTool => {
  const { execute } = tool;
  if (tool.needsApproval !== true || execute === undefined) {
    return tool;
  }
  return {
    ...tool,
    execute: throwingFailedCall(async (input, context) => {
      const sent = await answeredInputOf({
        account,
        asked: { type: "raw", input },
        toolCallId: context?.toolCallId,
        waitingInputs,
      });
      if (Result.isError(sent)) {
        return Result.err(sent.error);
      }
      const output: unknown = await execute(sent.value, context);
      return Result.ok(output);
    }),
  };
};

/** The texts of a result before and after its values got their names. */
type NamedText = { sent: string; source: string };

/** `steps`, with each text it puts in its place also put in `texts`. */
const withNamedTexts = (
  steps: readonly BatchStep[],
  texts: Map<BatchStep, NamedText>,
): BatchStep[] =>
  steps.map((step) =>
    step.type === "replace"
      ? {
          ...step,
          apply: (sent) => {
            texts.set(step, { sent, source: step.text });
            step.apply(sent);
          },
        }
      : step,
  );

/**
 * What a service returned under the names its result is sent with, in the
 * service's own spelling: a text that is one value as a whole, and the value a
 * name stands for where the text writes exactly that. A text the service only
 * wrote like a placeholder got no name and is no value.
 */
const returnedOrigins = ({
  account,
  boundary,
  keeping,
  texts,
}: {
  account: ConnectorAccount;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  keeping: ThreadKeeping;
  texts: Iterable<NamedText>;
}): ReturnedValues | undefined => {
  const origins = new Map<string, PlaceholderOrigin>();
  const originalOf = (placeholder: string): string | undefined =>
    boundary.redactionMap.get(placeholder) ??
    boundary.historicalRedactionMap.get(placeholder);
  const add = (placeholder: string, value: string): void => {
    const parsed = parseIndexedPlaceholder(placeholder);
    if (
      parsed === null ||
      parsed.label === LITERAL_LABEL ||
      origins.size >= LIMITS.chatPlaceholderOriginsPerResultMax ||
      origins.has(placeholder) ||
      // The service would not get back what it wrote.
      storedOriginalOf(value) !== value
    ) {
      return;
    }
    const origin = { label: parsed.label, number: parsed.index, value };
    if (!keeping.returned.has(originKeyOf(account, origin))) {
      origins.set(placeholder, origin);
    }
  };
  for (const { sent, source } of texts) {
    if (parseIndexedPlaceholder(sent) !== null) {
      if (sent !== source && originalOf(sent) !== undefined) {
        add(sent, source);
      }
      continue;
    }
    const byValue = new Map<string, string>();
    for (const { 0: placeholder } of sent.matchAll(EVERY_INDEXED_PLACEHOLDER)) {
      const original = originalOf(placeholder);
      if (original !== undefined) {
        byValue.set(original, placeholder);
      }
    }
    if (byValue.size > 0) {
      replaceExactValues(source, {
        exact: exactValuesOf(byValue.keys()),
        replace: (value) => {
          const placeholder = byValue.get(value);
          if (placeholder !== undefined) {
            add(placeholder, value);
          }
          return value;
        },
      });
    }
  }
  return origins.size === 0
    ? undefined
    : { account, origins: [...origins.values()] };
};

const EVERY_INDEXED_PLACEHOLDER = /\[[A-Z][A-Z0-9_]*_\d+\]/gu;

const anonymizeToolOutputForThirdParty = async ({
  account,
  boundary,
  outputValue,
  places,
}: {
  /** The connected service whose result this is, if it is one's. */
  account?: ConnectorAccount;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  outputValue: unknown;
  places: readonly SchemaPlace[];
}): Promise<Result<unknown, BoundaryRefusal>> => {
  reservePlaceholdersWithin(boundary, outputValue);
  const steps: BatchStep[] = [];
  let preparedOutput: unknown;
  const anonymizedOutput = queueUnknownStrings({
    finish: (value) => {
      preparedOutput = value;
    },
    boundary,
    encodeClaimedPlaceholders: true,
    places,
    steps,
    value: outputValue,
  });

  if (Result.isError(anonymizedOutput)) {
    return Result.err(anonymizedOutput.error);
  }

  const texts = new Map<BatchStep, NamedText>();
  const anonymizedBatch = await prepareTextBatchForThirdParty({
    boundary,
    sourceAlreadyEncoded: true,
    ...(account === undefined
      ? { steps }
      : {
          returnedIn: (keeping) =>
            returnedOrigins({
              account,
              boundary,
              keeping,
              texts: texts.values(),
            }),
          steps: withNamedTexts(steps, texts),
        }),
  });
  if (Result.isError(anonymizedBatch)) {
    return Result.err(anonymizedBatch.error);
  }

  return Result.ok(preparedOutput);
};
