import { convertSchemaToJsonSchema } from "@tanstack/ai";
import type {
  AnyServerTool,
  MCPToolSource,
  RunAgentResumeItem,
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
import { externalMcpConnectorSlugOf } from "@stll/api-contract/chat-tool-grants";
import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { decodeDeclared } from "@stll/mojibake/declared-charset";
import { isUuid } from "@stll/uuid-codec";

import type { ScopedDb } from "@/api/db/safe-db-types";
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
import { parseDataUrl, toDataUrl } from "@/api/lib/data-url";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import type { ToolSchemaInput } from "@/api/lib/tanstack-ai-schema";
import { isRecord } from "@/api/lib/type-guards";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import { protectValuesForAnonymization } from "@/api/mcp/field-markers";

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
      /** Indexed placeholder tokens present literally in provider-bound source text. */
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

/**
 * The restorations stored on `messages`, oldest first: the placeholders
 * earlier requests sent for the history a request reads.
 */
export const storedRestorationsOf = (
  messages: readonly Parameters<typeof chatMessageFromPersisted>[0][],
): ChatAnonRestoration[] =>
  messages.flatMap(({ content }) =>
    arrayOrEmpty(content.metadata?.anonRestorations?.pairs),
  );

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
 * placeholder and each other one gets the next number nothing has.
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
    if (parsed !== null) {
      placeholderOffsets.set(
        parsed.label,
        Math.max(placeholderOffsets.get(parsed.label) ?? 0, parsed.index),
      );
    }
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
  return { historicalRedactionMap, placeholderOffsets };
};

export const createChatThirdPartyBoundary = ({
  anonymizeFields,
  anonymizationScopeId,
  organizationId,
  scopedDb,
  sendMode,
  threadRestorations,
  workspaceId,
}: {
  anonymizeFields?: typeof anonymizeTextFields | undefined;
  anonymizationScopeId: string;
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
  sendMode: ChatSendMode;
  /** The restorations the history this request reads holds, oldest first
   *  (`storedRestorationsOf`). */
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
        ...threadPlaceholderMaps(threadRestorations),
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

const INDEXED_PLACEHOLDER = /^\[(?<label>[A-Z][A-Z0-9_]*)_(?<index>\d+)\]$/u;
const INDEXED_PLACEHOLDER_OCCURRENCE =
  /\[(?<label>[A-Z][A-Z0-9_]*)_(?<index>\d+)\]/gu;

const parseIndexedPlaceholder = (
  placeholder: string,
): { label: string; index: number } | null => {
  const match = INDEXED_PLACEHOLDER.exec(placeholder);
  const label = match?.groups?.["label"];
  const indexText = match?.groups?.["index"];
  if (label === undefined || indexText === undefined) {
    return null;
  }
  const index = Number.parseInt(indexText, 10);
  return Number.isSafeInteger(index) && index > 0 ? { label, index } : null;
};

const hasMapValue = (
  map: ReadonlyMap<string, string>,
  target: string,
): boolean => {
  for (const value of map.values()) {
    if (value === target) {
      return true;
    }
  }
  return false;
};

type ExistingPlaceholder = { original: string; placeholder: string };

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
  const spelling = sharedSpellingOf(original);
  let shared: ExistingPlaceholder | null = null;
  for (const [placeholder, mappedOriginal] of entries) {
    if (sharedSpellingOf(mappedOriginal) !== spelling) {
      continue;
    }
    if (
      boundary.sourcePlaceholders.has(placeholder) &&
      !hasMapValue(boundary.literalPlaceholderAliases, placeholder)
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
    for (const match of field.matchAll(INDEXED_PLACEHOLDER_OCCURRENCE)) {
      boundary.sourcePlaceholders.add(match[0]);
    }
  }
};

const encodeLateLiteralPlaceholders = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  text: string,
): string => {
  const replacements = new Map<string, string>();
  const restorableTokens = [
    ...boundary.redactionMap.keys(),
    ...boundary.historicalRedactionMap.keys(),
    ...boundary.literalPlaceholderAliases.keys(),
  ];
  for (const token of restorableTokens) {
    if (!text.includes(token)) {
      continue;
    }

    let index = boundary.literalPlaceholderAliases.size + 1;
    let alias = `[LITERAL_PLACEHOLDER_${String(index)}]`;
    while (
      text.includes(alias) ||
      boundary.redactionMap.has(alias) ||
      boundary.literalPlaceholderAliases.has(alias) ||
      boundary.sourcePlaceholders.has(alias)
    ) {
      index += 1;
      alias = `[LITERAL_PLACEHOLDER_${String(index)}]`;
    }
    boundary.literalPlaceholderAliases.set(alias, token);
    replacements.set(token, alias);
    boundary.sourcePlaceholders.add(token);
    boundary.sourcePlaceholders.add(alias);
  }
  return rewritePlaceholders(text, replacements);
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

const rewritePlaceholders = (
  text: string,
  replacements: Map<string, string>,
): string => {
  if (replacements.size === 0) {
    return text;
  }
  const pattern = new RegExp(
    [...replacements.keys()]
      .toSorted((a, b) => b.length - a.length)
      .map(escapeRegex)
      .join("|"),
    "gu",
  );
  return text.replaceAll(pattern, (placeholder) => {
    const replacement = replacements.get(placeholder);
    return replacement ?? placeholder;
  });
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
 *  thread or batch, and no text of its sources. */
const allocatePlaceholder = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  { batch, label }: { batch: ReadonlyMap<string, unknown>; label: string },
): string =>
  nextFreePlaceholder(boundary.placeholderOffsets, {
    isTaken: (placeholder) =>
      boundary.sourcePlaceholders.has(placeholder) ||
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
    const parsed = parseIndexedPlaceholder(placeholder);
    if (parsed === null) {
      redactionMap.set(placeholder, original);
      continue;
    }

    const existing = findExistingPlaceholder(boundary, parsed.label, original);
    if (existing !== null) {
      replacements.set(placeholder, existing.placeholder);
      redactionMap.set(existing.placeholder, existing.original);
      continue;
    }

    const nextPlaceholder = allocatePlaceholder(boundary, {
      batch: redactionMap,
      label: parsed.label,
    });
    replacements.set(placeholder, nextPlaceholder);
    redactionMap.set(nextPlaceholder, original);
  }

  return {
    ...result,
    fields: result.fields.map((field) =>
      rewritePlaceholders(field, replacements),
    ),
    redactionMap,
  };
};

const mergeRedactionMap = (
  target: Map<string, string>,
  source: Map<string, string> | undefined,
) => {
  if (!source) {
    return;
  }
  for (const [placeholder, original] of source) {
    if (!target.has(placeholder)) {
      target.set(placeholder, original);
    }
  }
};

type RestorationMode = "lenient" | "strict";

/** Told each placeholder a restoration replaced and the text it wrote. */
export type RestorationListener = (restoration: ChatAnonRestoration) => void;

type RestorableToken =
  | { type: "redaction"; restoration: ChatAnonRestoration }
  | { type: "literal"; text: string };

type PlaceholderReplacer = {
  mode: RestorationMode;
  lookup: ReadonlyMap<string, RestorableToken>;
  pattern: RegExp;
};

const PLACEHOLDER_INNER_RE = /^[A-Z][A-Z0-9_]*$/u;
const REGEX_SPECIALS = /[\\^$.*+?()[\]{}|]/gu;
const escapeRegex = (value: string) => value.replaceAll(REGEX_SPECIALS, "\\$&");

/**
 * The text `placeholder` is restored as, with the pair that lists it. The
 * replacer writes `original` and an answer stores the pair, so the text
 * written and the text listed are the same one.
 */
export const boundaryRestorationOf = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  placeholder: string,
): ChatAnonRestoration | undefined => {
  const original = boundary.redactionMap.get(placeholder);
  return original === undefined
    ? undefined
    : {
        original: rewritePlaceholders(
          original,
          boundary.literalPlaceholderAliases,
        ),
        placeholder,
      };
};

const buildPlaceholderReplacer = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  mode: RestorationMode,
): PlaceholderReplacer | null => {
  const lookup = new Map<string, RestorableToken>();
  // Bracketed placeholders are token boundaries already. The bare form needs
  // `\b` on both sides, so `PERSON_10` is not read as `PERSON_1` and a `0`.
  const bracketed: string[] = [];
  const bare: string[] = [];
  const add = (placeholder: string, token: RestorableToken) => {
    if (!lookup.has(placeholder)) {
      lookup.set(placeholder, token);
      bracketed.push(escapeRegex(placeholder));
    }
    const inner = placeholder.slice(1, -1);
    if (
      mode === "lenient" &&
      PLACEHOLDER_INNER_RE.test(inner) &&
      !lookup.has(inner)
    ) {
      lookup.set(inner, token);
      bare.push(escapeRegex(inner));
    }
  };
  for (const placeholder of boundary.redactionMap.keys()) {
    const restoration = boundaryRestorationOf(boundary, placeholder);
    if (restoration !== undefined) {
      add(placeholder, { type: "redaction", restoration });
    }
  }
  for (const [alias, literal] of boundary.literalPlaceholderAliases) {
    add(alias, { type: "literal", text: literal });
  }
  if (bracketed.length === 0) {
    return null;
  }
  // Longest first, so `[PERSON_10]` wins over an overlapping `[PERSON_1]`.
  const alternatives = (tokens: string[]) =>
    tokens.toSorted((a, b) => b.length - a.length).join("|");
  return {
    lookup,
    mode,
    pattern: new RegExp(
      bare.length === 0
        ? alternatives(bracketed)
        : `${alternatives(bracketed)}|\\b(?:${alternatives(bare)})\\b`,
      "gu",
    ),
  };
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

/**
 * One pass, so a text it writes is never read as a placeholder again, and
 * the listener is told by the same step that writes it.
 */
const restorePlaceholders = (
  text: string,
  { lookup, mode, pattern }: PlaceholderReplacer,
  onRestored: RestorationListener | undefined,
): string => {
  // Strict placeholders all start with a bracket, which most deltas lack.
  if (mode === "strict" && !text.includes("[")) {
    return text;
  }
  return text.replaceAll(pattern, (match) => {
    const token = lookup.get(match);
    if (token === undefined) {
      return match;
    }
    if (token.type === "literal") {
      return token.text;
    }
    onRestored?.(token.restoration);
    return token.restoration.original;
  });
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
  return replacer === null
    ? text
    : restorePlaceholders(text, replacer, undefined);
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
        restorePlaceholders(text, replacer, onRestored),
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
      if (names[index] === key) {
        holders.set(key, index);
      }
    }
    for (const [index, [key]] of entries.entries()) {
      const name = names[index] ?? key;
      const holder = holders.get(name) ?? index;
      holders.set(name, holder);
      if (holder !== index) {
        names[index] = key;
        clashes = true;
      }
    }
  }
  return Object.fromEntries(
    entries.map(([key, value], index) => [names[index] ?? key, value]),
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
 * did not survive it (`field_boundary`).
 */
const anonymizationFailure = (
  reason: "field_boundary" | "pipeline_error",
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

/**
 * Anonymize already-encoded fields in one call with the boundary's issued
 * placeholders protected, then renumber and restore them. The caller merges
 * the returned `redactionMap` once it accepts the fields. Any failure, a
 * damaged field structure included, is a refusal: nothing is forwarded.
 */
const anonymizeBoundaryFields = async ({
  boundary,
  encodedFields,
  sourceFields,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  encodedFields: string[];
  sourceFields: string[];
}): Promise<Result<AnonymizedTextFieldsResult, BoundaryRefusal>> => {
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

  const rewritten = rewriteBoundaryPlaceholders(
    boundary,
    anonymized.value.value,
  );
  const restored = protectedInput.value.restore(rewritten.fields);
  if (Result.isError(restored)) {
    return Result.err(anonymizationFailure("field_boundary", restored.error));
  }
  return Result.ok({ ...rewritten, fields: restored.value });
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
    replacements: [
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

const PLACEHOLDER_TOKEN_SPLIT = /(\[[A-Z][A-Z0-9_]*\])/u;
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
  const aliased = new Set(boundary.literalPlaceholderAliases.values());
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
      aliased.has(placeholder)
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
 */
const applyEarlierMappings = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  {
    batchRedactionMap,
    fields,
  }: {
    batchRedactionMap: ReadonlyMap<string, string>;
    fields: readonly string[];
  },
): { fields: string[]; used: Map<string, string> } => {
  const byOriginal = earlierMappingsByOriginal(boundary, batchRedactionMap);
  const used = new Map<string, string>();
  if (byOriginal.size === 0) {
    return { fields: [...fields], used };
  }
  const known = knownValuesOfBoundary(boundary, byOriginal);
  // A spelling that shares no placeholder has one of its own, so it is
  // restored as it was written.
  const bySpelling = new Map<
    string,
    { original: string; placeholder: string }
  >();
  const labelByKey = new Map<string, string>();
  for (const [original, mapping] of byOriginal) {
    const spelling = sharedSpellingOf(original);
    if (mapping.type === "named" && !bySpelling.has(spelling)) {
      bySpelling.set(spelling, { original, placeholder: mapping.placeholder });
    }
    const key = valueKey(original);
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
  const replaceKnown = (segment: string): string => {
    let replaced = "";
    let from = 0;
    for (const { end, start } of knownValueRangesIn(segment, known)) {
      replaced += segment.slice(from, start);
      replaced += placeholderOf(segment.slice(start, end));
      from = end;
    }
    return replaced + segment.slice(from);
  };
  return {
    fields: fields.map((field) =>
      field
        .split(PLACEHOLDER_TOKEN_SPLIT)
        .map((segment, index) =>
          // Odd indices are the captured placeholder tokens.
          index % 2 === 1 ? segment : replaceKnown(segment),
        )
        .join(""),
    ),
    used,
  };
};

/**
 * The fields the detector reads for `replacements`, and which of them each
 * replacement reads. The keys follow the values, each once: rows repeat their
 * keys, and short fields between the values would only split their text.
 */
const batchFieldsOf = (
  replacements: readonly TextReplacement[],
): { fields: string[]; indexes: number[] } => {
  const fields = replacements.flatMap(({ text, type }) =>
    type === "replace-key" ? [] : [text],
  );
  const indexOfKey = new Map<string, number>();
  let nextValue = 0;
  const indexes = replacements.map(({ text, type }) => {
    if (type !== "replace-key") {
      nextValue += 1;
      return nextValue - 1;
    }
    const index = indexOfKey.get(text) ?? fields.push(text) - 1;
    indexOfKey.set(text, index);
    return index;
  });
  return { fields, indexes };
};

const prepareTextBatchForThirdParty = async ({
  boundary,
  sourceAlreadyEncoded = false,
  replacements,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  sourceAlreadyEncoded?: boolean;
  replacements: TextReplacement[];
}): Promise<Result<void, BoundaryRefusal>> => {
  const { fields, indexes } = batchFieldsOf(replacements);
  if (fields.every((field) => field.length === 0)) {
    return Result.ok(undefined);
  }

  reserveSourcePlaceholders(boundary, fields);
  const anonymized = await anonymizeBoundaryFields({
    boundary,
    encodedFields: sourceAlreadyEncoded
      ? fields
      : fields.map((field) => encodeLateLiteralPlaceholders(boundary, field)),
    sourceFields: fields,
  });
  if (Result.isError(anonymized)) {
    return Result.err(anonymized.error);
  }
  const rewritten = anonymized.value;
  const forced = applyEarlierMappings(boundary, {
    batchRedactionMap: rewritten.redactionMap,
    fields: rewritten.fields,
  });
  const restoredFieldOf = (index: number): string =>
    forced.fields[indexes[index] ?? panic("Missing field of a replacement")] ??
    "";

  for (const [index, replacement] of replacements.entries()) {
    if (
      replacement.type === "reject-if-changed" &&
      rewritePlaceholders(
        restoredFieldOf(index),
        boundary.literalPlaceholderAliases,
      ) !== replacement.text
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

  mergeRedactionMap(boundary.redactionMap, rewritten.redactionMap);
  mergeRedactionMap(boundary.redactionMap, forced.used);
  for (const [index, replacement] of replacements.entries()) {
    if (replacement.type !== "reject-if-changed") {
      replacement.apply(restoredFieldOf(index));
    }
  }

  return Result.ok(undefined);
};

const queueTextReplacement = (
  replacements: TextReplacement[],
  text: string,
  apply: (value: string) => void,
) => {
  if (text.length === 0) {
    return;
  }

  replacements.push({ type: "replace", text, apply });
};

const queueOpaqueTextCheck = ({
  code,
  message,
  replacements,
  text,
}: {
  code: ChatTransportErrorCode;
  message: string;
  replacements: TextReplacement[];
  text: string;
}) => {
  if (text.length === 0) {
    return;
  }

  replacements.push({ type: "reject-if-changed", text, code, message });
};

const checkConnectorToolName = async ({
  boundary,
  name,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  name: string;
}): Promise<Result<void, BoundaryRefusal>> => {
  const replacements: TextReplacement[] = [];
  queueOpaqueTextCheck({
    code: CHAT_TRANSPORT_ERROR_CODE.connectorToolNameRefusal,
    message:
      "MCP tool names that contain sensitive data cannot cross an anonymized third-party boundary.",
    replacements,
    text: name,
  });
  return await prepareTextBatchForThirdParty({ boundary, replacements });
};

const anonymizePlainTextFile = ({
  part,
  replacements,
}: {
  part: ChatAttachmentPart;
  replacements: TextReplacement[];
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

  queueTextReplacement(replacements, text, (value) => {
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
    queueTextReplacement(replacements, filename, (value) => {
      filename = value;
      prepared.metadata = { ...prepared.metadata, filename };
    });
  }

  return Result.ok(prepared);
};

const preparePartForThirdParty = ({
  boundary,
  part,
  replacements,
  toolOfCall,
}: {
  boundary: ChatThirdPartyBoundary;
  part: ChatMessage["parts"][number];
  replacements: TextReplacement[];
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
      queueTextReplacement(replacements, part.content, (value) => {
        prepared.content = value;
      });
      return Result.ok(prepared);
    }
    case "image":
    case "document":
      return isChatAttachmentPart(part)
        ? anonymizePlainTextFile({ part, replacements })
        : refuseUnpreparedPart(part.type);
    case "tool-call":
    case "tool-result":
      return anonymizeToolPart({
        boundary,
        part,
        replacements,
        tool: toolOfCall(part.type === "tool-call" ? part.id : part.toolCallId),
      });
    case "structured-output":
      return anonymizeStructuredOutputPart({ boundary, part, replacements });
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
  replacements,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  part: StructuredOutputPart;
  replacements: TextReplacement[];
}): Result<StructuredOutputPart, BoundaryRefusal> =>
  Result.gen(function* () {
    const prepared: StructuredOutputPart = { ...part };

    const raw = parseToolResultContent(part.raw);
    switch (raw.type) {
      case "json": {
        const rawValue = yield* anonymizeUnknownStrings({
          apply: (value) => {
            prepared.raw = stringifyPreparedJson(value);
          },
          boundary,
          places: [],
          replacements,
          value: raw.value,
        });
        prepared.raw = stringifyPreparedJson(rawValue);
        break;
      }
      case "text":
        queueTextReplacement(replacements, part.raw, (value) => {
          prepared.raw = value;
        });
        break;
      default:
        raw satisfies never;
        return panic(`Unhandled structured output raw: ${String(raw)}`);
    }

    if (part.data !== undefined) {
      prepared.data = yield* anonymizeUnknownStrings({
        apply: (value) => {
          prepared.data = value;
        },
        boundary,
        places: [],
        replacements,
        value: part.data,
      });
    }

    if (part.partial !== undefined) {
      prepared.partial = yield* anonymizeUnknownStrings({
        apply: (value) => {
          prepared.partial = value;
        },
        boundary,
        places: [],
        replacements,
        value: part.partial,
      });
    }

    if (part.reasoning !== undefined) {
      queueTextReplacement(replacements, part.reasoning, (value) => {
        prepared.reasoning = value;
      });
    }

    if (part.errorMessage !== undefined) {
      queueTextReplacement(replacements, part.errorMessage, (value) => {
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
    const replacements: TextReplacement[] = [];

    for (const message of providerVisibleMessages) {
      const parts: ChatMessage["parts"] = [];

      for (const part of message.parts) {
        parts.push(
          yield* preparePartForThirdParty({
            boundary,
            part,
            replacements,
            toolOfCall: (callId) => calledTools.get(callId),
          }),
        );
      }

      prepared.push({ ...message, parts });
    }

    yield* Result.await(
      prepareTextBatchForThirdParty({ boundary, replacements }),
    );

    return Result.ok(prepared);
  });
};

const TECHNICAL_IDENTIFIER_KEYS = new Set([
  "callId",
  "documentId",
  "entityId",
  "fileId",
  "id",
  "ids",
  "messageId",
  "organizationId",
  "threadId",
  "toolCallId",
  "userId",
  "uuid",
  "uuids",
  "workspaceId",
]);

const TECHNICAL_IDENTIFIER_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|[a-z][a-z0-9]*_[A-Za-z0-9-]+)$/iu;

const containsForcedBoundaryValue = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  value: string,
): boolean => boundarySensitiveSurfaces(boundary, value).length > 0;

const shouldPreserveStructuredString = (
  key: string,
  value: string,
): boolean => {
  if (!TECHNICAL_IDENTIFIER_PATTERN.test(value)) {
    return false;
  }

  const normalized = key.toLocaleLowerCase();

  return (
    TECHNICAL_IDENTIFIER_KEYS.has(key) ||
    TECHNICAL_IDENTIFIER_KEYS.has(normalized) ||
    normalized.endsWith("_id") ||
    normalized.endsWith("_ids") ||
    normalized.endsWith("_uuid") ||
    normalized.endsWith("_uuids") ||
    key.endsWith("Id") ||
    key.endsWith("Ids") ||
    key.endsWith("ID") ||
    key.endsWith("IDs") ||
    key.endsWith("Uuid") ||
    key.endsWith("Uuids") ||
    key.endsWith("UUID") ||
    key.endsWith("UUIDs")
  );
};

/** A uuid names a record, not a person, unless it is one the boundary hides. */
const isOpenId = (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
  key: string,
): boolean => isUuid(key) && !containsForcedBoundaryValue(boundary, key);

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
  for (const entry of entries) {
    if (
      times.get(entry.key) !== 1 &&
      deanonymizeFromBoundary({ boundary, text: entry.key }) !== entry.source
    ) {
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
  boundary.redactionMap.set(placeholder, source);
  return placeholder;
};

/** Labels a key's own placeholder when the key it repeats holds none. */
const KEY_LABEL = "KEY";

const anonymizeUnknownStrings = ({
  apply,
  boundary,
  encodeClaimedPlaceholders = false,
  entries: preparedEntries,
  key,
  places,
  replacements,
  value,
}: {
  apply?: ((value: unknown) => void) | undefined;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  encodeClaimedPlaceholders?: boolean | undefined;
  /** Collects every object entry, which names what its key is sent as once
   *  the replacements are applied. */
  entries?: PreparedEntry[] | undefined;
  key?: string | undefined;
  /** The declared schemas `value` is read against; empty when it has none. */
  places: readonly SchemaPlace[];
  replacements: TextReplacement[];
  value: unknown;
}): Result<unknown, BoundaryRefusal> => {
  if (typeof value === "string") {
    const sourceValue = encodeClaimedPlaceholders
      ? encodeLateLiteralPlaceholders(boundary, value)
      : value;
    if (
      key &&
      shouldPreserveStructuredString(key, value) &&
      !containsForcedBoundaryValue(boundary, value)
    ) {
      return Result.ok(sourceValue);
    }

    let prepared = sourceValue;
    queueTextReplacement(replacements, sourceValue, (next) => {
      prepared = next;
      apply?.(prepared);
    });

    return Result.ok(prepared);
  }

  if (Array.isArray(value)) {
    return Result.gen(function* () {
      const output: unknown[] = [];

      for (let index = 0; index < value.length; index += 1) {
        const item: unknown = value.at(index);
        output[index] = yield* anonymizeUnknownStrings({
          apply: (next) => {
            output[index] = next;
            apply?.(output);
          },
          boundary,
          encodeClaimedPlaceholders,
          entries: preparedEntries,
          key,
          places: itemsAt(places, index),
          replacements,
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
    const openKeys = new Set<PreparedEntry>();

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
      if (
        !property.declared &&
        nestedKey.length > 0 &&
        !isOpenId(boundary, nestedKey)
      ) {
        openKeys.add(entry);
        replacements.push({
          type: "replace-key",
          text: entry.key,
          apply: (next) => {
            entry.key = next;
            openKeys.delete(entry);
            if (openKeys.size === 0) {
              writeEntries({ boundary, entries, output });
              apply?.(output);
            }
          },
        });
      }
      entry.value = yield* anonymizeUnknownStrings({
        apply: (next) => {
          entry.value = next;
          if (openKeys.size === 0) {
            setOwnProperty(output, entry.key, next);
            apply?.(output);
          }
        },
        boundary,
        encodeClaimedPlaceholders,
        entries: preparedEntries,
        key: nestedKey,
        places: property.places,
        replacements,
        value: nestedValue,
      });
    }

    writeEntries({ boundary, entries, output });
    return Result.ok(output);
  });
};

/**
 * Prepare an arbitrary application value for a third-party model boundary.
 * Every user-bearing string is anonymized in one batch, object keys included.
 * The field names its schema declares stay, and structured technical identifiers retain the same preservation rules as tool payloads.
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

  const replacements: TextReplacement[] = [];
  for (const [index, { places, value }] of values.entries()) {
    const anonymized = anonymizeUnknownStrings({
      apply: (next) => {
        prepared[index] = next;
      },
      boundary,
      encodeClaimedPlaceholders,
      entries,
      places,
      replacements,
      value,
    });
    if (Result.isError(anonymized)) {
      return Result.err(anonymized.error);
    }
    prepared[index] = anonymized.value;
  }

  const anonymizedBatch = await prepareTextBatchForThirdParty({
    boundary,
    sourceAlreadyEncoded: encodeClaimedPlaceholders,
    replacements,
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
  replacements,
  tool,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  part: ToolLikePart;
  replacements: TextReplacement[];
  /** The tool called, when this turn offers it. */
  tool: ChatTool | undefined;
}): Result<ToolLikePart, BoundaryRefusal> =>
  Result.gen(function* () {
    const prepared: ToolLikePart = { ...part };
    const declared = declaredSchemasOf(tool);

    if (part.type === "tool-call") {
      const parsedArguments = safeParseToolArguments(part.arguments);
      const argumentsResult = yield* anonymizeUnknownStrings({
        apply: (value) => {
          Reflect.set(prepared, "arguments", safeStringifyToolArguments(value));
        },
        boundary,
        places: declaredPlacesOf(declared.inputSchema),
        replacements,
        value: parsedArguments,
      });
      Reflect.set(
        prepared,
        "arguments",
        safeStringifyToolArguments(argumentsResult),
      );
    }

    if (part.type === "tool-result") {
      const content = yield* anonymizeToolResultContent({
        apply: (value) => {
          Reflect.set(prepared, "content", value);
        },
        boundary,
        content: part.content,
        places: declaredPlacesOf(declared.outputSchema),
        replacements,
      });
      Reflect.set(prepared, "content", content);
    }

    if ("input" in part) {
      const input = yield* anonymizeUnknownStrings({
        apply: (value) => {
          Reflect.set(prepared, "input", value);
        },
        boundary,
        places: declaredPlacesOf(declared.inputSchema),
        replacements,
        value: part.input,
      });
      Reflect.set(prepared, "input", input);
    }

    if ("output" in part) {
      const output = yield* anonymizeUnknownStrings({
        apply: (value) => {
          Reflect.set(prepared, "output", value);
        },
        boundary,
        places: declaredPlacesOf(declared.outputSchema),
        replacements,
        value: part.output,
      });
      Reflect.set(prepared, "output", output);
    }

    const errorText: unknown = Reflect.get(part, "errorText");
    if (typeof errorText === "string" && errorText.length > 0) {
      queueTextReplacement(replacements, errorText, (value) => {
        Reflect.set(prepared, "errorText", value);
      });
    }

    const title: unknown = Reflect.get(part, "title");
    if (typeof title === "string" && title.length > 0) {
      queueTextReplacement(replacements, title, (value) => {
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
      queueTextReplacement(replacements, approval.reason, (value) => {
        Reflect.set(prepared, "approval", { ...approval, reason: value });
      });
    }

    return Result.ok(prepared);
  });

const anonymizeToolResultContent = ({
  apply,
  boundary,
  content,
  places,
  replacements,
}: {
  apply: (value: ToolResultPart["content"]) => void;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  content: ToolResultPart["content"];
  places: readonly SchemaPlace[];
  replacements: TextReplacement[];
}): Result<ToolResultPart["content"], BoundaryRefusal> => {
  if (typeof content === "string") {
    return anonymizeToolResultTextContent({
      apply,
      boundary,
      content,
      places,
      replacements,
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
      queueTextReplacement(replacements, part.content, (value) => {
        preparedPart.content = value;
        apply(prepared);
      });
      return preparedPart;
    }

    queueOpaqueTextCheck({
      code: CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal,
      message:
        "Rich-media URLs that contain sensitive data cannot cross an anonymized third-party boundary.",
      replacements,
      text: part.source.value,
    });
    return { ...part, source: { ...part.source } };
  });

  for (const preparedPart of prepared) {
    if (preparedPart.type === "text" || preparedPart.metadata === undefined) {
      continue;
    }
    const metadata = anonymizeUnknownStrings({
      apply: (value) => {
        preparedPart.metadata = value;
        apply(prepared);
      },
      boundary,
      places: [],
      replacements,
      value: preparedPart.metadata,
    });
    if (Result.isError(metadata)) {
      return Result.err(metadata.error);
    }
    preparedPart.metadata = metadata.value;
  }

  return Result.ok(prepared);
};

const anonymizeToolResultTextContent = ({
  apply,
  boundary,
  content,
  places,
  replacements,
}: {
  apply: (value: string) => void;
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  content: string;
  places: readonly SchemaPlace[];
  replacements: TextReplacement[];
}): Result<string, BoundaryRefusal> => {
  const parsed = parseToolResultContent(content);
  if (parsed.type === "text") {
    let prepared = content;
    queueTextReplacement(replacements, content, (value) => {
      prepared = value;
      apply(value);
    });
    return Result.ok(prepared);
  }

  let prepared = safeStringifyToolResultContent({
    fallback: content,
    value: parsed.value,
  });

  const anonymized = anonymizeUnknownStrings({
    apply: (value) => {
      prepared = safeStringifyToolResultContent({ fallback: content, value });
      apply(prepared);
    },
    boundary,
    places,
    replacements,
    value: parsed.value,
  });
  if (Result.isError(anonymized)) {
    return Result.err(anonymized.error);
  }

  prepared = safeStringifyToolResultContent({
    fallback: content,
    value: anonymized.value,
  });
  return Result.ok(prepared);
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
export const prepareMcpToolSourceForThirdParty = async ({
  boundary,
  source,
}: {
  boundary: ChatThirdPartyBoundary;
  source: MCPToolSource;
}): Promise<Result<MCPToolSource, BoundaryRefusal>> => {
  if (boundary.type === "raw") {
    return Result.ok(source);
  }

  const prepared = await prepareMcpServerToolsForThirdParty({
    boundary,
    tools: await source.tools({ lazy: true }),
  });
  return prepared.map((tools) => ({
    ...source,
    tools: async ({ lazy = true } = {}) =>
      await Promise.resolve(lazy ? tools : tools.map(stripLazyToolFlag)),
  }));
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
  boundary,
  index = 0,
  prepared = [],
  tools,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  index?: number;
  prepared?: AnyServerTool[];
  tools: AnyServerTool[];
}): Promise<Result<AnyServerTool[], BoundaryRefusal>> => {
  const tool = tools.at(index);
  if (tool === undefined) {
    return Result.ok(prepared);
  }

  const preparedTool = await prepareMcpServerToolForThirdParty(boundary, tool);
  if (Result.isError(preparedTool)) {
    return Result.err(preparedTool.error);
  }
  prepared.push(preparedTool.value);
  return await prepareMcpServerToolsForThirdParty({
    boundary,
    index: index + 1,
    prepared,
    tools,
  });
};

const prepareMcpServerToolForThirdParty = async (
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>,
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

  return Result.ok({
    ...prepared,
    execute: async (input, context) => {
      const outputValue: unknown = await execute(
        restoreMcpInputSchemaKeys({
          restorations: inputKeyRestorations,
          value: input,
        }),
        context,
      );
      const anonymized = await anonymizeToolOutputForThirdParty({
        boundary,
        outputValue,
        places: [],
      });
      // The tool runtime reports a failed call by the error its execute
      // function throws.
      if (Result.isError(anonymized)) {
        throw anonymized.error;
      }
      return anonymized.value;
    },
  });
};

const anonymizeToolOutputForThirdParty = async ({
  boundary,
  outputValue,
  places,
}: {
  boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
  outputValue: unknown;
  places: readonly SchemaPlace[];
}): Promise<Result<unknown, BoundaryRefusal>> => {
  reservePlaceholdersWithin(boundary, outputValue);
  const replacements: TextReplacement[] = [];
  let preparedOutput: unknown;
  const anonymizedOutput = anonymizeUnknownStrings({
    apply: (value) => {
      preparedOutput = value;
    },
    boundary,
    encodeClaimedPlaceholders: true,
    places,
    replacements,
    value: outputValue,
  });

  if (Result.isError(anonymizedOutput)) {
    return Result.err(anonymizedOutput.error);
  }

  preparedOutput = anonymizedOutput.value;
  const anonymizedBatch = await prepareTextBatchForThirdParty({
    boundary,
    sourceAlreadyEncoded: true,
    replacements,
  });
  if (Result.isError(anonymizedBatch)) {
    return Result.err(anonymizedBatch.error);
  }

  return Result.ok(preparedOutput);
};
