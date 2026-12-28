import { Result } from "better-result";
import * as v from "valibot";

import { chatRefTokenSchema } from "./chat-ref-token";
import { isSafeIdValue } from "./safe-id";
import { SHOW_APP_LIMITS, showAppInputSchema } from "./stella-mcp-app";

/**
 * What a chat step looked up and what came back, recorded by the server for
 * the person reading the step, never for the model.
 *
 * A code step (`execute_typescript`) runs a script whose return value is
 * whatever the model wrote, often a truncated string. The ledger is recorded
 * beside it from the reads themselves, one entry per read the script made,
 * so what the step shows never depends on what the script chose to return.
 * It rides on the step's stored output under `CHAT_STEP_LEDGER_KEY`, so the
 * live stream and a reload carry the same entries, and the provider copy of
 * every message drops it (`withoutChatStepLedger`), so the model reads what
 * it would read without one.
 */
export const CHAT_STEP_LEDGER_KEY = "stepLedger";

/**
 * How much one step keeps. Past `calls` a read is only counted
 * (`callsOmitted`), past `refsPerCall` a found item is only counted
 * (`foundOmitted`), and every query, label and title is cut at `textLength`.
 * A script may loop over hundreds of reads; a person reads a dozen.
 */
export const CHAT_STEP_LEDGER_LIMITS = {
  calls: 16,
  refsPerCall: 20,
  queriesPerCall: 5,
  filtersPerCall: 8,
  textLength: 240,
  /** Characters of one app read's serialized input; past them it is null. */
  appInputChars: 8 * 1024,
} as const;

/** Filters a read narrowed by, as the person would name them. */
export const CHAT_STEP_FILTER_KINDS = [
  "country",
  "court",
  "decisionType",
  "documentType",
  "status",
  "language",
  "dateFrom",
  "dateTo",
  "asOf",
] as const;
export type ChatStepFilterKind = (typeof CHAT_STEP_FILTER_KINDS)[number];

const boundedText = v.pipe(
  v.string(),
  v.maxLength(CHAT_STEP_LEDGER_LIMITS.textLength),
);
const nullableText = v.nullable(boundedText);

const chatStepFilterSchema = v.strictObject({
  kind: v.picklist(CHAT_STEP_FILTER_KINDS),
  value: boundedText,
});

const countSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

/**
 * A case-law decision as an answer names it. Only its stella id and case
 * number are always there: a read that left out the decision's details, or
 * a search still running, names no court, and the step keeps what the
 * answer said rather than leaving the decision out.
 */
const decisionIdentityEntries = {
  decisionId: boundedText,
  caseNumber: boundedText,
  court: nullableText,
  courtAbbreviation: nullableText,
  country: nullableText,
  decisionDate: nullableText,
  ecli: nullableText,
  /** The stella reader. */
  url: nullableText,
  /** The publisher's page. */
  sourceUrl: nullableText,
} as const;

/**
 * A found item, named the way chat names it in citations: a case-law
 * decision by its stella id and citation parts, the passages of one
 * decision a search inside it matched, a statute (or one provision of it)
 * by ELI and anchor with the version it was read in, and a matter document
 * or matter by its title.
 */
const chatStepRefSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("decision"),
    ...decisionIdentityEntries,
    /** The decision's headnote or popular name, one line. */
    summary: nullableText,
  }),
  v.strictObject({
    type: v.literal("decisionPassages"),
    ...decisionIdentityEntries,
    /** How many of its passages held the words searched for. */
    hitCount: v.pipe(countSchema, v.minValue(1)),
  }),
  v.strictObject({
    type: v.literal("statute"),
    eli: boundedText,
    /** The provision's publisher anchor; null for the whole act. */
    anchor: nullableText,
    /** The provision's printed citation, or the act's title. */
    label: boundedText,
    /** The first day of the version that was read. */
    validFrom: nullableText,
    validTo: nullableText,
    url: nullableText,
    sourceUrl: nullableText,
  }),
  // A matter item is named by its title and by the chat ref the model reads
  // it by, never by an id: the ledger rides on a tool result, and a tool
  // result carries no tenant id. The stored message binds each ref it holds
  // (`readChatStepRefTargets`), which is where the item opens.
  v.strictObject({
    type: v.literal("document"),
    ref: chatRefTokenSchema("entity"),
    title: boundedText,
    kind: nullableText,
  }),
  v.strictObject({
    type: v.literal("matter"),
    ref: chatRefTokenSchema("matter"),
    title: boundedText,
  }),
]);

/**
 * How one read ended, as its own answer says:
 *
 * - `ok`: it answered; `found` names what it found that a person can open,
 *   which for some reads (a task list, a usage figure) is nothing.
 * - `nothingFound`: its answer itself states that nothing matched: a
 *   complete answer with no results, no passage holding the words, no
 *   requested item there.
 * - `error`: it did not go through, or its answer answered nothing that was
 *   asked: a country whose law is not served here, a batch none of whose
 *   entries could be read.
 */
const CHAT_STEP_CALL_OUTCOMES = ["ok", "nothingFound", "error"] as const;

/** Whether a read with each outcome went through. */
export const CHAT_STEP_CALL_ANSWERED = {
  ok: true,
  nothingFound: true,
  error: false,
} as const satisfies Record<(typeof CHAT_STEP_CALL_OUTCOMES)[number], boolean>;

const chatStepCallSchema = v.strictObject({
  /** The read's registry name (`search_case_law`). */
  tool: boundedText,
  queries: v.pipe(
    v.array(boundedText),
    v.maxLength(CHAT_STEP_LEDGER_LIMITS.queriesPerCall),
  ),
  filters: v.pipe(
    v.array(chatStepFilterSchema),
    v.maxLength(CHAT_STEP_LEDGER_LIMITS.filtersPerCall),
  ),
  outcome: v.picklist(CHAT_STEP_CALL_OUTCOMES),
  found: v.pipe(
    v.array(chatStepRefSchema),
    v.maxLength(CHAT_STEP_LEDGER_LIMITS.refsPerCall),
  ),
  foundOmitted: countSchema,
});

const appInputFits = (input: unknown): boolean => {
  const text = Result.try((): unknown => JSON.stringify(input)).unwrapOr(null);
  return (
    typeof text === "string" &&
    text.length <= CHAT_STEP_LEDGER_LIMITS.appInputChars
  );
};

/**
 * A read of the step an app can show, under the id the turn gave it. The
 * request that ran the read holds its result; a later request of the same
 * turn runs the read again from `input`. An input past the limit is stored
 * as null: only its own request can show that read, and its id stays taken.
 */
const chatStepAppReadSchema = v.strictObject({
  appId: showAppInputSchema.entries.app_id,
  tool: boundedText,
  input: v.nullable(
    v.pipe(
      v.record(v.string(), v.unknown()),
      v.check(
        (input) => appInputFits(input),
        "Keep the input within its limit.",
      ),
    ),
  ),
});
export type ChatStepAppRead = v.InferOutput<typeof chatStepAppReadSchema>;

/** `read` as a step's ledger keeps it. */
export const toChatStepAppRead = ({
  appId,
  input,
  tool,
}: {
  appId: string;
  input: Record<string, unknown>;
  tool: string;
}): ChatStepAppRead => ({
  appId,
  tool,
  input: appInputFits(input) ? input : null,
});

/** The app reads of a ledger. The calls are what the person reads, so an
 *  entry this release cannot read is left out and costs them nothing. */
const chatStepAppReadsSchema = v.pipe(
  v.unknown(),
  v.transform((entries): ChatStepAppRead[] =>
    (Array.isArray(entries) ? entries : [])
      .flatMap((entry: unknown) => {
        const read = v.safeParse(chatStepAppReadSchema, entry);
        return read.success ? [read.output] : [];
      })
      .slice(0, SHOW_APP_LIMITS.appsPerTurn),
  ),
);

export const chatStepLedgerSchema = v.strictObject({
  calls: v.pipe(
    v.array(chatStepCallSchema),
    v.maxLength(CHAT_STEP_LEDGER_LIMITS.calls),
  ),
  callsOmitted: countSchema,
  /** Absent when the step ran no read an app can show. */
  apps: v.optional(chatStepAppReadsSchema),
});

export type ChatStepFilter = v.InferOutput<typeof chatStepFilterSchema>;
export type ChatStepRef = v.InferOutput<typeof chatStepRefSchema>;
export type ChatStepCall = v.InferOutput<typeof chatStepCallSchema>;
export type ChatStepLedger = v.InferOutput<typeof chatStepLedgerSchema>;
export type ChatStepCallOutcome = ChatStepCall["outcome"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The ledger a stored step output carries, or null when it carries none or
 * one this release cannot read. Stored output is untrusted at the page, so
 * it is parsed, never cast.
 */
export const readChatStepLedger = (output: unknown): ChatStepLedger | null => {
  if (!isRecord(output) || !Object.hasOwn(output, CHAT_STEP_LEDGER_KEY)) {
    return null;
  }
  const parsed = v.safeParse(
    chatStepLedgerSchema,
    output[CHAT_STEP_LEDGER_KEY],
  );
  return parsed.success ? parsed.output : null;
};

/**
 * `output` without its ledger: what the model reads of a step. Returns the
 * same value when there is no ledger, so callers can tell a change by
 * reference.
 */
export const withoutChatStepLedger = (output: unknown): unknown => {
  if (!isRecord(output) || !Object.hasOwn(output, CHAT_STEP_LEDGER_KEY)) {
    return output;
  }
  const { [CHAT_STEP_LEDGER_KEY]: _ledger, ...rest } = output;
  return rest;
};

/** Where a matter item of a step opens: the item its chat ref is bound to. */
export type ChatStepRefTarget =
  | { type: "document"; entityId: string; matterId: string }
  | { type: "matter"; matterId: string };

const boundResource = <TType extends "entity" | "workspace">(type: TType) =>
  v.object({
    type: v.literal(type),
    id: v.pipe(v.string(), v.check(isSafeIdValue)),
  });

/** The two ref bindings a step names; any other binding is skipped. */
const refBindingSchema = v.variant("kind", [
  v.object({
    kind: v.literal("entity"),
    ref: chatRefTokenSchema("entity"),
    entity: boundResource("entity"),
    workspace: boundResource("workspace"),
  }),
  v.object({
    kind: v.literal("matter"),
    ref: chatRefTokenSchema("matter"),
    workspace: boundResource("workspace"),
  }),
]);

const refContextSchema = v.object({
  version: v.literal(2),
  refs: v.array(v.unknown()),
});

/**
 * Where each matter item a message's steps name opens, by its chat ref: the
 * binding the stored message keeps for every ref it holds
 * (`metadata.refContext`, written by the API's ref registry when the turn is
 * stored). A ref the message does not bind opens nowhere, and a binding is
 * only a pointer: whether the viewer may still open its item is that item's
 * own authorized read to decide. Stored metadata is untrusted at the page,
 * so it is parsed, never cast.
 */
export const readChatStepRefTargets = (
  refContext: unknown,
): ReadonlyMap<string, ChatStepRefTarget> => {
  const context = v.safeParse(refContextSchema, refContext);
  const targets = new Map<string, ChatStepRefTarget>();
  if (!context.success) {
    return targets;
  }
  for (const entry of context.output.refs) {
    const binding = v.safeParse(refBindingSchema, entry);
    if (!binding.success) {
      continue;
    }
    const { output } = binding;
    targets.set(
      output.ref,
      output.kind === "entity"
        ? {
            type: "document",
            entityId: output.entity.id,
            matterId: output.workspace.id,
          }
        : { type: "matter", matterId: output.workspace.id },
    );
  }
  return targets;
};

/** The key's JSON spelling, for a cheap check before parsing tool content. */
export const CHAT_STEP_LEDGER_JSON_KEY = `"${CHAT_STEP_LEDGER_KEY}"`;
