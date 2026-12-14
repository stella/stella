import { panic, Result } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";
import type * as v from "valibot";

import {
  CHAT_STEP_LEDGER_LIMITS,
  type ChatStepCall,
  type ChatStepCallOutcome,
  type ChatStepFilter,
  type ChatStepFilterKind,
  type ChatStepLedger,
  type ChatStepRef,
} from "@stll/api-contract/chat-step-ledger";
import { WORDING_MISS } from "@stll/api-contract/legal-resolve";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { SEARCH_PAGINATION_COMPLETE } from "@stll/api-contract/search";

import {
  type ChatProjectableToolName,
  READ_TOOL_REF_FIELD_MAP,
  type RegistryReadToolName,
} from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { RegistryReadAnswer } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { DECISION_READ_STATUS } from "@/api/lib/case-law/decision-read-vocabulary";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { parseStrippingUndeclaredKeys } from "@/api/lib/chat/tool-output-degrade";
import { PROVISION_STATUS } from "@/api/lib/legal-search/legislation-provision-vocabulary";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The server half of the step ledger (`@stll/api-contract/chat-step-ledger`):
 * which reads a code step made and what each one found, taken from the reads
 * themselves rather than from what the script returned.
 *
 * Every found item comes from the read's own answer after egress, the
 * answer an MCP client of the same member would receive, so nothing a source
 * withholds and nothing the member may not read can appear: a read the
 * member may not make is refused before it answers, and a matter item from
 * outside the turn's authorized matters is dropped here as well.
 *
 * A matter document or a matter is named by its title and by the chat ref
 * the turn's ref registry spells it with (`ent_3`, `mat_1`), the ref the
 * model reads it by, never by an id: the ledger rides on a tool result. The
 * stored message binds each ref it holds (`refContext`), which is how a page
 * opens the item later.
 */

/** Where one read of a script leaves its answer for the ledger. */
export type ChatStepCallSink = {
  answered: (answer: RegistryReadAnswer) => void;
};

/** A sink that keeps nothing, for reads outside a recorded step. */
const DISCARDING_STEP_CALL_SINK: ChatStepCallSink = {
  answered: () => undefined,
};

/**
 * The turn's chat refs for a matter document and a matter, minted (or
 * reused) by the turn's one ref registry, so a step names an item by the
 * spelling the model reads it by.
 */
type ChatStepRefMinter = {
  document: (target: { entityId: string; matterId: string }) => string;
  matter: (matterId: string) => string;
};

export type ChatStepRefScope = {
  /** The matters the turn may read; a matter item outside them is dropped. */
  workspaceIds: ReadonlySet<string>;
  refs: ChatStepRefMinter;
};

/**
 * A step's scope in a turn: the matters it may name, by the refs of the
 * turn's own registry. That is the registry the read's projection mints into
 * what the script receives, so the step and the model spell an item alike,
 * and the stored message binds the ref (`collectRefBindings`).
 */
export const chatStepRefScope = ({
  refRegistry,
  workspaceIds,
}: {
  refRegistry: ChatRefRegistry;
  workspaceIds: Iterable<string>;
}): ChatStepRefScope => ({
  workspaceIds: new Set(workspaceIds),
  refs: {
    document: ({ entityId, matterId }) =>
      refRegistry.toEntityRef({
        entityId: brandPersistedEntityId(entityId),
        workspaceId: brandPersistedWorkspaceId(matterId),
      }),
    matter: (matterId) =>
      refRegistry.toMatterRef(brandPersistedWorkspaceId(matterId)),
  },
});

/**
 * One item a read found and the key it is told apart by. A public item is
 * kept as found; a matter item carries the matter it belongs to, which
 * decides whether the turn may name it, and gets its chat ref only once it
 * is kept. Neither id is ever kept.
 */
type FoundItem = { key: string } & (
  | { type: "public"; ref: ChatStepRef }
  | {
      type: "document";
      entityId: string;
      matterId: string;
      title: string;
      kind: string | null;
    }
  | { type: "matter"; matterId: string; title: string }
);

/** What one answer says it found. */
type StepReading =
  /**
   * A complete answer and everything it names; an empty list is the answer
   * itself stating that nothing matched.
   */
  | { type: "complete"; items: readonly FoundItem[] }
  /**
   * An answer that is not the whole of what was asked: a later page, a page
   * with more after it or cut short, or a batch with entries it could not
   * answer. It names what it holds and states nothing about the rest.
   */
  | { type: "part"; items: readonly FoundItem[] }
  /** Still running when the step went on: what had finished by then. */
  | { type: "running"; items: readonly FoundItem[] }
  /**
   * An answer that answers nothing that was asked: a search declined for a
   * country whose law is not served here, or a batch none of whose entries
   * could be answered. It names nothing and states nothing about what would
   * match, so the read is recorded as not through.
   */
  | { type: "unanswered" };

const clip = (value: string): string =>
  value.length <= CHAT_STEP_LEDGER_LIMITS.textLength
    ? value
    : `${value.slice(0, CHAT_STEP_LEDGER_LIMITS.textLength - 1)}…`;

/** A value an answer may leave out, or state blank, as the ledger keeps it. */
const textOrNull = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : clip(trimmed);
};

type DecisionIdentity = Omit<
  Extract<ChatStepRef, { type: "decision" }>,
  "type" | "summary"
>;

/**
 * A decision as an answer names it, from whatever the answer carries: a
 * search hit names its court and links, a read that left out the details
 * and a search still running name its id and case number alone.
 */
const decisionIdentity = (decision: {
  decisionId: string;
  caseNumber: string;
  court?: string | null | undefined;
  courtAbbreviation?: string | null | undefined;
  country?: string | null | undefined;
  decisionDate?: string | null | undefined;
  ecli?: string | null | undefined;
  url?: string | null | undefined;
  source_url?: string | null | undefined;
}): DecisionIdentity => ({
  decisionId: clip(decision.decisionId),
  caseNumber: clip(decision.caseNumber),
  court: textOrNull(decision.court),
  courtAbbreviation: textOrNull(decision.courtAbbreviation),
  country: textOrNull(decision.country),
  // A search hit dates its decision as an instant at midnight UTC.
  decisionDate: textOrNull(decision.decisionDate)?.slice(0, 10) ?? null,
  ecli: textOrNull(decision.ecli),
  url: textOrNull(decision.url),
  sourceUrl: textOrNull(decision.source_url),
});

const foundDecision = (
  identity: DecisionIdentity,
  summary: string | null,
): FoundItem => ({
  key: `decision:${identity.decisionId}`,
  type: "public",
  ref: { type: "decision", ...identity, summary },
});

const foundPassages = (
  identity: DecisionIdentity,
  hitCount: number,
): FoundItem => ({
  key: `decision:${identity.decisionId}`,
  type: "public",
  ref: { type: "decisionPassages", ...identity, hitCount },
});

/** A decision's popular name, where its publisher metadata states one. */
const popularNameOf = (metadata: unknown): string | null => {
  const value = isRecord(metadata) ? metadata["popularName"] : undefined;
  return typeof value === "string" ? textOrNull(value) : null;
};

const foundStatute = (statute: {
  eli: string;
  anchor?: string | null | undefined;
  citation?: string | null | undefined;
  title?: string | null | undefined;
  versionValidFrom: string | null;
  versionValidTo: string | null;
  url: string | null;
  source_url?: string | undefined;
}): FoundItem => {
  const eli = clip(statute.eli);
  const anchor = textOrNull(statute.anchor);
  const validFrom = textOrNull(statute.versionValidFrom);
  return {
    key: `statute:${eli}#${anchor ?? ""}@${validFrom ?? ""}`,
    type: "public",
    ref: {
      type: "statute",
      eli,
      anchor,
      label:
        textOrNull(statute.citation) ??
        textOrNull(statute.title) ??
        anchor ??
        eli,
      validFrom,
      validTo: textOrNull(statute.versionValidTo),
      url: textOrNull(statute.url),
      sourceUrl: textOrNull(statute.source_url),
    },
  };
};

const foundDocument = (document: {
  documentId: string;
  matterId: string;
  name: string;
  kind: string | null;
}): FoundItem => ({
  key: `document:${document.matterId}:${document.documentId}`,
  type: "document",
  entityId: document.documentId,
  matterId: document.matterId,
  title: clip(document.name),
  kind: textOrNull(document.kind),
});

/** The matter a ref the read was called with resolved to, by input path. */
const inputMatterOf = (
  answer: Pick<RegistryReadAnswer, "inputMatterIds">,
  path: string,
): string =>
  answer.inputMatterIds[path] ??
  panic(`A read named its matter by ${path} without resolving it`);

/** One read's answer, as its tool's own output contract types it. */
type StepReadAnswer<TData> = Omit<RegistryReadAnswer, "data"> & {
  data: TData;
};

/** How a step reads one tool's answers, bound to that tool's projection. */
type StepRecordReader<TProjection extends v.GenericSchema> = {
  readonly projection: TProjection;
  readonly read: (answer: RegistryReadAnswer) => StepReading;
};

/**
 * A step reader over `projection`, the output contract its tool's answers
 * are projected for the model by. It sees each answer as that contract
 * types it, so it cannot require a field the tool may leave out, and it
 * decides for every branch of the contract what the answer found.
 */
const stepReader = <TProjection extends v.GenericSchema>(
  projection: TProjection,
  read: (answer: StepReadAnswer<v.InferOutput<TProjection>>) => StepReading,
): StepRecordReader<TProjection> => ({
  projection,
  read: (answer) => {
    // The parse the model's projection of the same answer passes
    // (`projectForChat`) before the read resolves; an answer that fails it
    // fails the read, whose entry then keeps no answer.
    const parsed = parseStrippingUndeclaredKeys(projection, answer.data);
    return Result.isOk(parsed)
      ? read({ ...answer, data: parsed.value.output })
      : panic("A read answered outside its own output contract");
  },
});

const isAbsent = (value: unknown): boolean =>
  value === undefined || value === null;

/**
 * What a page of a paged answer found. Only a first page with nothing
 * after it, read to the end, is the whole answer, so only there does an
 * empty page state that nothing matched. A call that carries a
 * continuation token collects the work stored under it, which may be a
 * later page whatever this call's own arguments say, so it is never taken
 * for a first page.
 */
const pageReading = (
  args: RegistryReadAnswer["args"],
  page: {
    nextCursor: string | null;
    paginationOutcome?: { type: string } | undefined;
  },
  items: readonly FoundItem[],
): StepReading => {
  const firstPage =
    isAbsent(args["cursor"]) && isAbsent(args["continuation_token"]);
  const readToTheEnd =
    page.paginationOutcome === undefined ||
    page.paginationOutcome.type === SEARCH_PAGINATION_COMPLETE.type;
  return firstPage && page.nextCursor === null && readToTheEnd
    ? { type: "complete", items }
    : { type: "part", items };
};

/**
 * What a batch read found, from whether each of its entries was answered:
 * every entry answered is the whole answer, some is a part of it, and none
 * is a read that answered nothing asked. An answered entry may find
 * nothing; an unanswered one (never looked up, or not readable) states
 * nothing either way.
 */
const batchReading = (
  answered: readonly boolean[],
  items: readonly FoundItem[],
): StepReading => {
  if (answered.every(Boolean)) {
    return { type: "complete", items };
  }
  return answered.some(Boolean)
    ? { type: "part", items }
    : { type: "unanswered" };
};

/** Whether a batch decision read answered an entry with each status. */
const DECISION_ENTRY_ANSWERED = {
  [DECISION_READ_STATUS.found]: true,
  // The answer that no decision the public may read has the id.
  [DECISION_READ_STATUS.notFound]: true,
  [DECISION_READ_STATUS.pending]: false,
  [DECISION_READ_STATUS.readFailed]: false,
} as const satisfies Record<
  (typeof DECISION_READ_STATUS)[keyof typeof DECISION_READ_STATUS],
  boolean
>;

/** Whether an `uncovered_date` provision entry with each reason answered. */
const UNCOVERED_DATE_ANSWERED = {
  [WORDING_MISS.beforeFirst]: true,
  [WORDING_MISS.afterLast]: true,
  [WORDING_MISS.gap]: true,
  [WORDING_MISS.unavailable]: false,
  [WORDING_MISS.never]: true,
  [WORDING_MISS.repealed]: true,
  // Whether a version applies could not be said.
  [WORDING_MISS.publisherWindowInconsistent]: false,
} as const satisfies Record<
  (typeof WORDING_MISS)[keyof typeof WORDING_MISS],
  boolean
>;

type ProjectedReadName = ChatProjectableToolName<
  typeof READ_TOOL_REF_FIELD_MAP
>;
type ReadProjection<TName extends ProjectedReadName> =
  (typeof READ_TOOL_REF_FIELD_MAP)[TName]["projection"];

/**
 * What each read's answer names, by tool, each over its own projection.
 * Exhaustive over the read catalog, so a new read cannot ship without
 * deciding what its step row shows; `null` records the call (what was
 * asked, whether it went through) with nothing found and nothing stated,
 * for reads whose answer is not a citable item.
 */
type StepReaders = {
  [TName in RegistryReadToolName]: TName extends ProjectedReadName
    ? StepRecordReader<ReadProjection<TName>> | null
    : null;
};

export const STEP_RECORD_READERS = {
  search_case_law: stepReader(
    READ_TOOL_REF_FIELD_MAP.search_case_law.projection,
    ({ args, data }) => {
      if (!("status" in data)) {
        return pageReading(
          args,
          data,
          data.results.map((hit) =>
            foundDecision(
              decisionIdentity(hit),
              textOrNull(hit.headnote?.text),
            ),
          ),
        );
      }
      switch (data.status) {
        case "running":
          // Nothing had finished yet: no partial answer to name from.
          if (data.partial === null) {
            return { type: "running", items: [] };
          }
          return {
            type: "running",
            items: data.partial.decisions.map((decision) =>
              foundDecision(decisionIdentity(decision), null),
            ),
          };
        case "unavailable":
          return { type: "unanswered" };
        default:
          data satisfies never;
          return panic("Unhandled case-law search answer");
      }
    },
  ),
  read_case_law_decision: stepReader(
    READ_TOOL_REF_FIELD_MAP.read_case_law_decision.projection,
    ({ data }) =>
      batchReading(
        // A decision not fetched yet, or whose read failed, is not an
        // answer that it holds nothing.
        data.items.map(({ status }) => DECISION_ENTRY_ANSWERED[status]),
        data.items.flatMap((item) => {
          if (item.status !== DECISION_READ_STATUS.found) {
            return [];
          }
          const { decision } = item;
          const identity = decisionIdentity(decision);
          // A read with `query` answers the passages that hold its words.
          if (decision.matches !== undefined) {
            return decision.matches.hitCount > 0
              ? [foundPassages(identity, decision.matches.hitCount)]
              : [];
          }
          return [
            foundDecision(
              identity,
              popularNameOf(decision.metadata) ??
                textOrNull(decision.textFields?.headnote),
            ),
          ];
        }),
      ),
  ),
  search_legislation: stepReader(
    READ_TOOL_REF_FIELD_MAP.search_legislation.projection,
    ({ args, data }) => {
      if (!("status" in data)) {
        return pageReading(args, data, data.results.map(foundStatute));
      }
      switch (data.status) {
        case "running":
          return { type: "running", items: [] };
        case "unavailable":
          return { type: "unanswered" };
        default:
          data satisfies never;
          return panic("Unhandled legislation search answer");
      }
    },
  ),
  read_statute: stepReader(
    READ_TOOL_REF_FIELD_MAP.read_statute.projection,
    ({ data }) => ({
      type: "complete",
      // A read with `query` that no provision holds found nothing in the act.
      items:
        data.statute.matches?.hitCount === 0
          ? []
          : [foundStatute(data.statute)],
    }),
  ),
  read_statute_provisions: stepReader(
    READ_TOOL_REF_FIELD_MAP.read_statute_provisions.projection,
    ({ data }) => {
      const entries = data.items.map(
        (item): { answered: boolean; found: readonly FoundItem[] } => {
          switch (item.status) {
            case PROVISION_STATUS.found:
              return { answered: true, found: [foundStatute(item)] };
            // The provision is there; only its wording does not travel.
            case PROVISION_STATUS.textWithheld:
              return {
                answered: true,
                found: [
                  foundStatute({
                    ...item,
                    url: item.url ?? null,
                    versionValidFrom: null,
                    versionValidTo: null,
                  }),
                ],
              };
            case PROVISION_STATUS.notFound:
            case PROVISION_STATUS.provisionNotFound:
              return { answered: true, found: [] };
            // A date no version covers is an answer; publisher dates that
            // leave the version undecided are not.
            case PROVISION_STATUS.uncoveredDate:
              return {
                answered: UNCOVERED_DATE_ANSWERED[item.reason],
                found: [],
              };
            // An entry its input refused was never looked up.
            case PROVISION_STATUS.invalid:
              return { answered: false, found: [] };
            default:
              item satisfies never;
              return panic("Unhandled provision read entry");
          }
        },
      );
      return batchReading(
        entries.map(({ answered }) => answered),
        entries.flatMap(({ found }) => found),
      );
    },
  ),
  search_across_matters: stepReader(
    READ_TOOL_REF_FIELD_MAP.search_across_matters.projection,
    ({ args, data }) => pageReading(args, data, data.hits.map(foundDocument)),
  ),
  read_content_across_matters: stepReader(
    READ_TOOL_REF_FIELD_MAP.read_content_across_matters.projection,
    ({ data }) => ({ type: "complete", items: [foundDocument(data)] }),
  ),
  list_documents: stepReader(
    READ_TOOL_REF_FIELD_MAP.list_documents.projection,
    (answer) => {
      const matterId = inputMatterOf(answer, "matter_id");
      return pageReading(
        answer.args,
        answer.data,
        answer.data.documents.map((document) =>
          foundDocument({
            documentId: document.id,
            matterId,
            name: document.name,
            kind: document.kind,
          }),
        ),
      );
    },
  ),
  read_document: stepReader(
    READ_TOOL_REF_FIELD_MAP.read_document.projection,
    (answer) => ({
      type: "complete",
      items: [
        foundDocument({
          documentId: answer.data.documentId,
          matterId: inputMatterOf(answer, "document_id"),
          name: answer.data.name,
          // Only the current version's answer names a kind.
          kind: "kind" in answer.data ? answer.data.kind : null,
        }),
      ],
    }),
  ),
  list_matters: stepReader(
    READ_TOOL_REF_FIELD_MAP.list_matters.projection,
    ({ args, data }) =>
      pageReading(
        args,
        data,
        data.matters.map((matter): FoundItem => ({
          key: `matter:${matter.id}`,
          type: "matter",
          matterId: matter.id,
          title: clip(matter.name),
        })),
      ),
  ),
  fetch: null,
  search: null,
  list_contacts: null,
  resolve_case_law_decision: null,
  resolve_law_citation: null,
  case_law_coverage: null,
  read_case_law_citations: null,
  verify_quote: null,
  read_contact: null,
  list_templates: null,
  preview_template_conditions: null,
  list_properties: null,
  list_tasks: null,
  lookup_business_registry: null,
  check_counterparty: null,
  lookup_court_proceeding: null,
  list_clauses: null,
  list_playbooks: null,
  list_reader_annotations: null,
  read_site_notes: null,
  list_time_entries: null,
  resolve_rate: null,
  list_invoices: null,
  get_usage: null,
  search_guidance: null,
  read_guidance: null,
  read_provision_history: null,
  search_boe_legislation: null,
  list_audit_log: null,
  prepare_feedback: null,
  list_capabilities: null,
  describe_capability: null,
  [MCP_CAPABILITY_EXECUTORS.read]: null,
  open_case_law_decision: null,
  read_case_law_decision_blocks: null,
  preview_cited_provision: null,
  list_case_law_courts: null,
  compare_documents_download: null,
  read_file_delivery_text: null,
  reformat_into_template_download: null,
} as const satisfies StepReaders;

/** The arguments a person recognises as a filter, by argument name. */
const FILTER_ARGS = [
  ["country", "country"],
  ["court", "court"],
  ["courts", "court"],
  ["decision_type", "decisionType"],
  ["document_type", "documentType"],
  ["status", "status"],
  ["language", "language"],
  ["date_from", "dateFrom"],
  ["date_to", "dateTo"],
  ["as_of", "asOf"],
] as const satisfies readonly (readonly [string, ChatStepFilterKind])[];

const textValues = (value: unknown): string[] => {
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((entry: unknown) =>
    typeof entry === "string" && entry.trim().length > 0
      ? [clip(entry.trim())]
      : [],
  );
};

/** What a read searched for, in the words it was given. */
const readQueries = (args: Record<string, unknown>): string[] =>
  [
    ...new Set([...textValues(args["queries"]), ...textValues(args["query"])]),
  ].slice(0, CHAT_STEP_LEDGER_LIMITS.queriesPerCall);

const readFilters = (args: Record<string, unknown>): ChatStepFilter[] =>
  FILTER_ARGS.flatMap(([arg, kind]) =>
    textValues(args[arg]).map((value) => ({ kind, value })),
  ).slice(0, CHAT_STEP_LEDGER_LIMITS.filtersPerCall);

/** Whether the turn may name `item`: a matter item only from its matters. */
const isInScope = (item: FoundItem, scope: ChatStepRefScope | undefined) =>
  item.type === "public" || scope?.workspaceIds.has(item.matterId) === true;

const scopeRefs = (scope: ChatStepRefScope | undefined): ChatStepRefMinter =>
  scope?.refs ?? panic("A matter item was kept outside the turn's matters");

/** What the ledger keeps of an in-scope item: a matter item by its ref. */
const keptRef = (
  item: FoundItem,
  scope: ChatStepRefScope | undefined,
): ChatStepRef => {
  switch (item.type) {
    case "public":
      return item.ref;
    case "document":
      return {
        type: "document",
        ref: scopeRefs(scope).document({
          entityId: item.entityId,
          matterId: item.matterId,
        }),
        title: item.title,
        kind: item.kind,
      };
    case "matter":
      return {
        type: "matter",
        ref: scopeRefs(scope).matter(item.matterId),
        title: item.title,
      };
    default:
      item satisfies never;
      return panic("Unhandled step ledger item");
  }
};

const STEP_RECORD_READER_BY_TOOL: ReadonlyMap<
  string,
  { readonly read: (answer: RegistryReadAnswer) => StepReading } | null
> = new Map(Object.entries(STEP_RECORD_READERS));

/** What `tool`'s answer says, or null for a read that names nothing. */
const readingOf = (
  tool: string,
  answer: RegistryReadAnswer,
): StepReading | null =>
  STEP_RECORD_READER_BY_TOOL.get(tool)?.read(answer) ?? null;

/** How a read settled: whether what it resolved with reached the script. */
type ChatStepSettlement = "ok" | "error";

/** A call's outcome, from how it settled and what its answer says. */
const outcomeOf = (
  settlement: ChatStepSettlement,
  reading: StepReading | null,
): ChatStepCallOutcome => {
  if (settlement === "error") {
    return "error";
  }
  switch (reading?.type) {
    case undefined:
      return "ok";
    // The read went through but answered nothing that was asked.
    case "unanswered":
      return "error";
    case "part":
      return "ok";
    case "complete":
      return reading.items.length === 0 ? "nothingFound" : "ok";
    case "running":
      return "running";
    default:
      reading satisfies never;
      return panic("Unhandled step reading");
  }
};

type RecordStepCallProps = {
  tool: string;
  /** The arguments the script passed, for a read that never answered. */
  callArgs: unknown;
  answer: RegistryReadAnswer | undefined;
  outcome: ChatStepSettlement;
};

/** One step's ledger, filled as its reads settle. */
export type ChatStepLedgerRecorder = {
  record: (props: RecordStepCallProps) => void;
  ledger: () => ChatStepLedger;
};

export const createChatStepLedgerRecorder = (
  scope?: ChatStepRefScope,
): ChatStepLedgerRecorder => {
  const calls: ChatStepCall[] = [];
  let callsOmitted = 0;
  return {
    record: ({ tool, callArgs, answer, outcome }) => {
      if (calls.length >= CHAT_STEP_LEDGER_LIMITS.calls) {
        callsOmitted += 1;
        return;
      }
      const args = answer?.args ?? (isRecord(callArgs) ? callArgs : {});
      const reading =
        outcome === "ok" && answer !== undefined
          ? readingOf(tool, answer)
          : null;
      const seen = new Set<string>();
      const named =
        reading === null || reading.type === "unanswered"
          ? []
          : reading.items.filter((item) => {
              if (!isInScope(item, scope) || seen.has(item.key)) {
                return false;
              }
              seen.add(item.key);
              return true;
            });
      calls.push({
        tool: clip(tool),
        queries: readQueries(args),
        filters: readFilters(args),
        outcome: outcomeOf(outcome, reading),
        // Only a kept item is given a ref; one past the limit is counted.
        found: named
          .slice(0, CHAT_STEP_LEDGER_LIMITS.refsPerCall)
          .map((item) => keptRef(item, scope)),
        foundOmitted: Math.max(
          0,
          named.length - CHAT_STEP_LEDGER_LIMITS.refsPerCall,
        ),
      });
    },
    ledger: () => ({ calls: [...calls], callsOmitted }),
  };
};

/** The read in flight on this async path, inside a recorded step. */
const currentStepCall = new AsyncLocalStorage<ChatStepCallSink>();

/**
 * Run one read of a recorded step, settling its ledger entry by how it
 * ended. `run` resolves to what the script receives; whatever it returns or
 * throws passes through unchanged.
 */
export const runRecordedStepCall = async <T>({
  recorder,
  tool,
  callArgs,
  run,
}: {
  recorder: ChatStepLedgerRecorder;
  tool: string;
  callArgs: unknown;
  run: () => Promise<T>;
}): Promise<T> => {
  let answer: RegistryReadAnswer | undefined;
  const sink: ChatStepCallSink = {
    answered: (value) => {
      answer = value;
    },
  };
  // The read's own settlement decides its entry; whatever it resolves or
  // rejects with reaches the script untouched. A read that rejected never
  // got here, so its entry keeps no answer.
  const settled: { outcome: ChatStepSettlement } = { outcome: "error" };
  return await currentStepCall
    .run(sink, run)
    .then((value) => {
      settled.outcome = "ok";
      return value;
    })
    .finally(() => {
      recorder.record({
        tool,
        callArgs,
        answer: settled.outcome === "ok" ? answer : undefined,
        outcome: settled.outcome,
      });
    });
};

/** The sink of the read on this async path, or one that keeps nothing. */
export const stepCallSink = (): ChatStepCallSink =>
  currentStepCall.getStore() ?? DISCARDING_STEP_CALL_SINK;
