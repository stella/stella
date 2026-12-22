/**
 * The one way to change what citation resolution reads about a decision: its
 * identifier rows, its existence, or a column `CASE_LAW_DECISION_INPUTS`
 * marks as a resolution input.
 *
 * `writeDecisionResolution` reads those inputs for the declared decisions
 * before and after the caller's write, in one statement each, and invalidates
 * from the difference, so no writer has to know what its write changed:
 *
 * - A decision a citation may resolve to changed (an input, its removal, an
 *   identifier, a retype that reads it, or the row came or went): the
 *   citations resolved to it are decided again (the first page in this
 *   transaction, the rest through the host queue), old and new legacy keys
 *   are queued for reopening, and old and new identifiers are queued as
 *   arrivals. An arrival for a key the decision no longer holds revives the
 *   citations that key left ambiguous or unmatched.
 * - An alias retired a copy into its canonical decision, or was undone: the
 *   copy no longer answers, or answers again, so it changed as above. A
 *   canonical decision that lost a copy may hold links only the copy's keys
 *   gave it, so those are decided again too.
 * - A version of a judgment gained or lost its text, which picks the version
 *   a link opens: the links it may lose, or take from the other versions, are
 *   decided again. A decision with no other version held, or grouped with
 *   other rulings by its docket, has nothing to pick between: nothing is
 *   reopened, and no other judgment's citations ever are.
 * - A language group began or ceased to hold several rulings, which decides
 *   whether its links may open another version at all: every link into the
 *   group is decided again, whatever the citing decision's date. A removal
 *   takes its ruling out of the group.
 * - The decision that cites changed (its country, date or language): its
 *   own citations are decided again.
 *
 * The write's callback gets a `DecisionResolutionWriteTransaction`, the only
 * transaction the write-owner lint accepts for those writes, and returns the
 * decisions it wrote; writing one it did not declare is a bug and panics.
 * Nothing here takes a lock: the snapshot reads are plain reads, and the
 * graph admission the caller already holds orders the write. A write that
 * changes what the citation statistics count a decision by also reaches its
 * neighbours' rows, so the caller takes them with the decision's own, in id
 * order, before any of them (`lockCaseLawDecisionRowsForRemoval`); a write
 * over a stored decision without them is refused before it runs, unless its
 * caller declares that it keeps those inputs (`CountedInputsWrite`).
 */
import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import {
  type CaseLawDecisionInput,
  caseLawDecisionInputsFor,
  type CaseLawDecisionResolutionColumn,
} from "@/api/db/case-law-decision-trigger-inputs";
import { stellaIngestion } from "@/api/db/rls";
import {
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
} from "@/api/db/schema";
import { withTightenedSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { SafeId } from "@/api/lib/branded-types";
import { caseNumberMatchKey } from "@/api/lib/case-law/case-number-match-key";
import {
  type DecisionIdentifiersArrival,
  enqueueCitationArrivals,
} from "@/api/lib/case-law/citation-arrival-queue";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CitationHostReopenReason } from "@/api/lib/case-law/citation-host-reopen-consts";
import { enqueueCitationKeyReopens } from "@/api/lib/case-law/citation-key-reopen";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";
import {
  groupHoldsSeveralRulingsSql,
  groupRulingsByLanguageSql,
  isDecisionIdentifierType,
  publishedHolderSql,
  reopenCitationsFrom,
  resolvableHolderSql,
  settleReopenedCitations,
} from "@/api/lib/case-law/citation-resolution";
import {
  recordCitationReopenRun,
  reopenCitationsResolvedTo,
  requeueCitationsResolvedTo,
  withdrawCitationsResolvedTo,
} from "@/api/lib/case-law/citation-resolution-transitions";
import type { ReopenedCitations } from "@/api/lib/case-law/citation-resolution-transitions";
import {
  identifierRetypeReadsSql,
  retypeReadsFrom,
} from "@/api/lib/case-law/identifier-retypes";
import { holdsDecisionNeighbourRows } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { READ_BUDGETS } from "@/api/lib/db/read-budgets";
import {
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
} from "@/api/lib/legal-search/partial-observation-sql";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

declare const RESOLUTION_WRITE: unique symbol;

/** A transaction inside `writeDecisionResolution`'s write. */
export type DecisionResolutionWriteTransaction<
  TTx extends CitationGraphTransaction = CitationGraphTransaction,
> = TTx & { readonly [RESOLUTION_WRITE]: true };

/** The decisions a write touched, as its `RETURNING` reported them. */
export type WrittenDecisions = ReadonlySet<SafeId<"caseLawDecision">>;

type DecisionIdentifierState = {
  type: DecisionIdentifierType;
  value: string;
  normalizedValue: string;
};

/** What resolution reads about one decision, or that it does not exist. */
export type DecisionResolutionState =
  | { present: false }
  | {
      present: true;
      /** Inputs read on a decision a citation may resolve to. */
      holder: readonly (string | null)[];
      /** Inputs that pick which version of a judgment a link opens. */
      version: readonly (string | null)[];
      /** Inputs read on the decision that cites. */
      citing: readonly (string | null)[];
      /** Inputs the citation statistics count by. */
      counted: readonly (string | null)[];
      /** Whether each identifier retype reads the row. */
      retypeReads: readonly boolean[];
      identifiers: readonly DecisionIdentifierState[];
      /** The retired copies whose identifiers the decision answers for. */
      copies: readonly string[];
      citationKey: string | null;
      languageGroupKey: string | null;
      language: string;
      /** Whether it may answer a citation, so its group counts it. */
      isResolvable: boolean;
      country: string;
      decisionDate: string | null;
    };

// Every listed column is one of the table's, so renaming or dropping one
// fails to compile here, where the table is read.
true satisfies
  | CaseLawDecisionInput["column"]
  | CaseLawDecisionResolutionColumn extends keyof typeof caseLawDecisions.$inferSelect
  ? true
  : never;

// The input list imports nothing, so the one flag it names is held here to
// the marker the publication rule reads.
({
  field: PARTIAL_OBSERVATION_KEY,
  flag: PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY,
}) satisfies Omit<
  Extract<CaseLawDecisionInput["read"], { kind: "json-flag" }>,
  "kind"
>;

const HOLDER_INPUTS = caseLawDecisionInputsFor("resolution-holder");
const VERSION_INPUTS = caseLawDecisionInputsFor("resolution-version");
const CITING_INPUTS = caseLawDecisionInputsFor("resolution-citing");
const COUNTED_INPUTS = caseLawDecisionInputsFor("citation-statistics");

const inputSql = (decision: SQL, input: CaseLawDecisionInput): SQL => {
  const column = sql`${decision}.${sql.identifier(
    caseLawDecisions[input.column].name,
  )}`;
  const { read } = input;
  switch (read.kind) {
    case "value":
      return sql`${column}::text`;
    case "json-field":
      return sql`${column} ->> ${read.field}`;
    case "json-flag":
      return sql`(${column} -> ${read.field}::text ->> ${read.flag}::text IS NOT DISTINCT FROM 'true')::text`;
    case "presence":
      return sql`(${column} IS NOT NULL)::text`;
    default: {
      read satisfies never;
      return panic(`Unhandled decision input read: ${String(read)}`);
    }
  }
};

const inputsArraySql = (
  decision: SQL,
  inputs: readonly CaseLawDecisionInput[],
): SQL =>
  sql`ARRAY[${sql.join(
    inputs.map((input) => inputSql(decision, input)),
    sql`, `,
  )}]::text[]`;

/**
 * One statement: the resolution state of every declared decision. Read once
 * before and once after each resolution write; its pages are measured as
 * `statement.caseLaw.decisionResolutionSnapshot`.
 */
export const decisionResolutionSnapshotSql = (
  decisionIds: readonly SafeId<"caseLawDecision">[],
): SQL => {
  const decision = sql.raw("d");
  return sql`
    SELECT wanted.id::text AS id,
           current_user = ${stellaIngestion.name} AS ingestion_role,
           d.id IS NOT NULL AS present,
           ${inputsArraySql(decision, HOLDER_INPUTS)} AS holder,
           ${inputsArraySql(decision, VERSION_INPUTS)} AS version,
           ${inputsArraySql(decision, CITING_INPUTS)} AS citing,
           ${inputsArraySql(decision, COUNTED_INPUTS)} AS counted,
           ${identifierRetypeReadsSql(decision)} AS retype_reads,
           d.citation_key,
           d.language_group_key,
           d.language,
           ${resolvableHolderSql(decision)} AS resolvable,
           d.country,
           d.decision_date::text AS decision_date,
           COALESCE((
             SELECT jsonb_agg(
                      jsonb_build_array(i.type, i.value, i.normalized_value)
                      ORDER BY i.type, i.normalized_value, i.value
                    )
               FROM ${caseLawDecisionIdentifiers} i
              WHERE i.decision_id = wanted.id
           ), '[]'::jsonb) AS identifiers,
           ARRAY(
             SELECT copy.retired_decision_id::text
               FROM ${caseLawDecisionAliases} copy
              WHERE copy.canonical_decision_id = wanted.id
           ) AS copies
      FROM unnest(string_to_array(${decisionIds.join(
        ",",
      )}, ',')::uuid[]) AS wanted(id)
      LEFT JOIN ${caseLawDecisions} d ON d.id = wanted.id`;
};

const isNullableString = (item: unknown): item is string | null =>
  item === null || typeof item === "string";

const nullableStrings = (value: unknown): (string | null)[] =>
  Array.isArray(value) && value.every(isNullableString)
    ? value
    : panic("Invalid decision resolution snapshot inputs");

const identifierStates = (value: unknown): DecisionIdentifierState[] =>
  Array.isArray(value)
    ? value.map((item: unknown) => {
        if (
          !Array.isArray(item) ||
          typeof item[0] !== "string" ||
          typeof item[1] !== "string" ||
          typeof item[2] !== "string"
        ) {
          return panic("Invalid decision resolution snapshot identifier");
        }
        return {
          type: decisionIdentifierType(item[0]),
          value: item[1],
          normalizedValue: item[2],
        };
      })
    : panic("Invalid decision resolution snapshot identifiers");

const decisionIdentifierType = (value: string): DecisionIdentifierType =>
  isDecisionIdentifierType(value)
    ? value
    : panic(`Unknown decision identifier type ${value}`);

const decodeState = (row: Record<string, unknown>): DecisionResolutionState => {
  if (row["present"] !== true) {
    return { present: false };
  }
  const country = row["country"];
  const citationKey = row["citation_key"];
  const languageGroupKey = row["language_group_key"];
  const language = row["language"];
  const isResolvable = row["resolvable"];
  const decisionDate = row["decision_date"];
  const retypeReads = row["retype_reads"];
  const copies = row["copies"];
  if (
    typeof country !== "string" ||
    typeof language !== "string" ||
    typeof isResolvable !== "boolean" ||
    !(languageGroupKey === null || typeof languageGroupKey === "string") ||
    !(citationKey === null || typeof citationKey === "string") ||
    !(decisionDate === null || typeof decisionDate === "string") ||
    !Array.isArray(retypeReads) ||
    !retypeReads.every((read) => typeof read === "boolean") ||
    !Array.isArray(copies) ||
    !copies.every((copy) => typeof copy === "string")
  ) {
    return panic("Invalid decision resolution snapshot row");
  }
  return {
    present: true,
    holder: nullableStrings(row["holder"]),
    version: nullableStrings(row["version"]),
    citing: nullableStrings(row["citing"]),
    counted: nullableStrings(row["counted"]),
    retypeReads,
    identifiers: identifierStates(row["identifiers"]),
    copies,
    citationKey,
    languageGroupKey,
    language,
    isResolvable,
    country,
    decisionDate,
  };
};

const SNAPSHOT_STATEMENT_DEADLINE_MS =
  READ_BUDGETS["statement.caseLaw.decisionResolutionSnapshot"]
    .statementDeadlineMs;

/**
 * The rows of a read this write makes about its decisions. It runs in the
 * writer's transaction under the snapshot's own deadline, or the writer's
 * when that is tighter, and hands the writer's back for the statements after
 * it.
 */
const readDecisionRows = async (
  tx: CitationGraphTransaction,
  statement: SQL,
): Promise<unknown[]> =>
  executedRows(
    await withTightenedSharedStatementTimeout(
      tx,
      SNAPSHOT_STATEMENT_DEADLINE_MS,
      async () =>
        // audit: skip — reads public case-law decisions
        await tx.execute(statement),
    ),
  );

const readStates = async (
  tx: CitationGraphTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<{
  states: Map<SafeId<"caseLawDecision">, DecisionResolutionState>;
  /** Whether the transaction already runs as `stella_ingestion`. */
  ingestionRole: boolean;
}> => {
  const read = await readDecisionRows(
    tx,
    decisionResolutionSnapshotSql(decisionIds),
  );
  const rows = read.map((row) =>
    isRecord(row) &&
    typeof row["id"] === "string" &&
    typeof row["ingestion_role"] === "boolean"
      ? row
      : panic("Invalid decision resolution snapshot row"),
  );
  return {
    states: new Map(
      rows.map((row) => [
        brandPersistedCaseLawDecisionId(String(row["id"])),
        decodeState(row),
      ]),
    ),
    ingestionRole: rows.every((row) => row["ingestion_role"] === true),
  };
};

const sameStrings = (
  left: readonly (string | boolean | null)[],
  right: readonly (string | boolean | null)[],
): boolean =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

/**
 * Resolution reads an identifier by its type and normalized value; its
 * stated spelling only for an ECLI, whose sheet the resolver reads from it
 * (`SHEET_SOURCE_SQL` in `citation-resolution.ts`). A new spelling of any
 * other identity answers nobody differently.
 */
const SPELLING_READ: ReadonlySet<DecisionIdentifierType> = new Set([
  DECISION_IDENTIFIER_TYPES.ECLI,
]);

type PresentState = Extract<DecisionResolutionState, { present: true }>;

/**
 * Whether a stored decision changed what the citation statistics count it
 * by. One that arrives has no neighbour yet, and the deletion of one locks
 * them in its own trigger.
 */
const statisticsChanged = (
  before: DecisionResolutionState,
  after: DecisionResolutionState,
): boolean =>
  before.present &&
  after.present &&
  !sameStrings(before.counted, after.counted);

/**
 * A decision's stored identifiers as resolution compares them: by type and
 * match key, whatever year form each side printed
 * (`case-number-match-key.ts`), and an ECLI also by its spelling.
 */
const identifierKeys = (state: PresentState): string[] =>
  state.identifiers.map(({ type, value, normalizedValue }) =>
    JSON.stringify([
      type,
      caseNumberMatchKey(normalizedValue),
      SPELLING_READ.has(type) ? value : null,
    ]),
  );

/**
 * The identities resolution answers a decision under: its identifiers, and
 * its citation key, under which it answers as a case number with or without
 * an identifier row stating it. Recording the docket it already answers under
 * answers nobody differently, unless a retype reads the holder's case-number
 * rows as another type too (`retypeReadsFrom`): the row then answers
 * citations the key does not, so the key stands for no row.
 */
const answeredIdentities = (state: PresentState): string[] => [
  ...identifierKeys(state),
  ...(state.citationKey === null ||
  retypeReadsFrom(state.retypeReads, DECISION_IDENTIFIER_TYPES.CASE_NUMBER)
    ? []
    : [
        JSON.stringify([
          DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          caseNumberMatchKey(state.citationKey),
          null,
        ]),
      ]),
];

const sameKeys = (
  before: readonly string[],
  after: readonly string[],
): boolean => {
  const left = new Set(before);
  const right = new Set(after);
  return left.size === right.size && [...left].every((key) => right.has(key));
};

const sameIdentities = (before: PresentState, after: PresentState): boolean =>
  sameKeys(answeredIdentities(before), answeredIdentities(after));

/**
 * Whether the decision's stored identifiers changed. Each one queues as an
 * arrival even when the decision already answered under it by its citation
 * key: the arrival revives only citations left unmatched or ambiguous, which
 * the stated identifier may now answer, and contests no resolved edge.
 */
export const identifiersChanged = (
  before: DecisionResolutionState,
  after: DecisionResolutionState,
): boolean =>
  before.present &&
  after.present &&
  !sameKeys(identifierKeys(before), identifierKeys(after));

/** Whether a citation resolving to the decision could be answered differently. */
export const holderChanged = (
  before: DecisionResolutionState,
  after: DecisionResolutionState,
): boolean =>
  before.present !== after.present ||
  (before.present &&
    after.present &&
    (!sameStrings(before.holder, after.holder) ||
      !sameStrings(before.retypeReads, after.retypeReads) ||
      !sameIdentities(before, after) ||
      // A gained copy answered for itself before; the copy's own change
      // announces it.
      before.copies.some((copy) => !after.copies.includes(copy))));

/**
 * Whether the decision may take a link from another version of its judgment,
 * or lose one to it. Only a judgment held in several versions has a link to
 * move (`hostsWhoseLinksMayMove`).
 */
export const versionChanged = (
  before: DecisionResolutionState,
  after: DecisionResolutionState,
): boolean =>
  before.present &&
  after.present &&
  !sameStrings(before.version, after.version);

/**
 * The decisions whose links may open another version now that `decisionIds`
 * gained or lost their text. A version that lost it can only lose its own
 * links, and one that gained it can only take the other versions'. None where
 * the judgment is held in one version, or where the group holds several
 * rulings, whose links never move; a group read here has one row a language.
 */
const hostsWhoseLinksMayMove = async (
  tx: CitationGraphTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<SafeId<"caseLawDecision">[]> => {
  if (decisionIds.length === 0) {
    return [];
  }
  const rows = await readDecisionRows(
    tx,
    sql`
    SELECT DISTINCT
           CASE WHEN ${publishedHolderSql("held")}
                THEN other.id ELSE held.id END::text AS id
      FROM unnest(string_to_array(${decisionIds.join(
        ",",
      )}, ',')::uuid[]) AS changed(id)
      JOIN ${caseLawDecisions} held ON held.id = changed.id
      JOIN ${caseLawDecisions} other
        ON other.language_group_key = held.language_group_key
       AND other.id <> held.id
       AND ${resolvableHolderSql(sql.raw("other"))}
     WHERE NOT ${groupHoldsSeveralRulingsSql(sql.raw("held.language_group_key"))}`,
  );
  return rows.map(decisionIdOfRow);
};

/** How many more rulings of each language each group counts after the write. */
type GroupChanges = ReadonlyMap<string, ReadonlyMap<string, number>>;

/**
 * The language groups the write changed the count of, by language. A removed
 * decision keeps its row and its group key, and leaves the count.
 */
export const groupChangesOf = (
  states: readonly {
    before: DecisionResolutionState;
    after: DecisionResolutionState;
  }[],
): GroupChanges => {
  const changes = new Map<string, Map<string, number>>();
  const count = (state: DecisionResolutionState, by: number) => {
    if (
      !state.present ||
      !state.isResolvable ||
      state.languageGroupKey === null
    ) {
      return;
    }
    const { languageGroupKey, language } = state;
    const group = changes.get(languageGroupKey) ?? new Map<string, number>();
    changes.set(languageGroupKey, group);
    const rows = (group.get(language) ?? 0) + by;
    if (rows === 0) {
      group.delete(language);
    } else {
      group.set(language, rows);
    }
  };
  for (const { before, after } of states) {
    count(after, 1);
    count(before, -1);
  }
  return new Map([...changes].filter(([, group]) => group.size > 0));
};

/**
 * The groups that hold several rulings on one side of the write alone, from
 * the rulings each language has after it. A group the write itself formed is
 * none: its rows are new, which nothing links to yet, or came from another
 * group, which decides their links again already (`holderChanged`).
 */
export const regroupedRulings = (
  changes: GroupChanges,
  rulingsAfter: GroupChanges,
): string[] =>
  [...changes].flatMap(([group, changed]) => {
    const after = rulingsAfter.get(group) ?? new Map<string, number>();
    const counts = [...new Set([...after.keys(), ...changed.keys()])].map(
      (language) => {
        const held = after.get(language) ?? 0;
        return { held, heldBefore: held - (changed.get(language) ?? 0) };
      },
    );
    const isFormed = counts.every(({ heldBefore }) => heldBefore === 0);
    const several = counts.some(({ held }) => held > 1);
    const severalBefore = counts.some(({ heldBefore }) => heldBefore > 1);
    return isFormed || several === severalBefore ? [] : [group];
  });

/**
 * Every decision of a group that began or ceased to hold several rulings
 * (`groupHoldsSeveralRulingsSql`), one removed by the write included. That
 * decides for each link into the group whether it may open another version,
 * whatever the date of the row that changed it, so an arrival, which no older
 * citation answers to, does not cover it. Bounded by the groups' own rows.
 */
const hostsOfRegroupedRulings = async (
  tx: CitationGraphTransaction,
  states: readonly {
    before: DecisionResolutionState;
    after: DecisionResolutionState;
  }[],
): Promise<SafeId<"caseLawDecision">[]> => {
  const changes = groupChangesOf(states);
  if (changes.size === 0) {
    return [];
  }
  const counted = await readDecisionRows(
    tx,
    sql`
    SELECT changed.group_key, by_language.language, by_language.held
      FROM jsonb_array_elements_text(${JSON.stringify([
        ...changes.keys(),
      ])}::text::jsonb) AS changed(group_key)
      CROSS JOIN LATERAL ${groupRulingsByLanguageSql(
        sql.raw("changed.group_key"),
      )} by_language`,
  );
  const rulingsAfter = new Map<string, Map<string, number>>();
  for (const row of counted) {
    if (
      !isRecord(row) ||
      typeof row["group_key"] !== "string" ||
      typeof row["language"] !== "string" ||
      typeof row["held"] !== "number"
    ) {
      return panic("Invalid language group count row");
    }
    const group =
      rulingsAfter.get(row["group_key"]) ?? new Map<string, number>();
    rulingsAfter.set(row["group_key"], group.set(row["language"], row["held"]));
  }
  const regrouped = regroupedRulings(changes, rulingsAfter);
  if (regrouped.length === 0) {
    return [];
  }
  const rows = await readDecisionRows(
    tx,
    sql`
    SELECT member.id::text AS id
      FROM jsonb_array_elements_text(${JSON.stringify(
        regrouped,
      )}::text::jsonb) AS regrouped(group_key)
      JOIN ${caseLawDecisions} member
        ON member.language_group_key = regrouped.group_key`,
  );
  return rows.map(decisionIdOfRow);
};

const decisionIdOfRow = (row: unknown): SafeId<"caseLawDecision"> =>
  isRecord(row) && typeof row["id"] === "string"
    ? brandPersistedCaseLawDecisionId(row["id"])
    : panic("Invalid decision id row");

/**
 * Whether the decision's own citations could be answered differently. Only
 * a jurisdiction whose decisions keep their citations in the graph has any
 * for the resolver to answer (`citationModeOf`); a US decision's citations
 * are its document's annotations, which no input here moves.
 */
export const citingChanged = (
  before: DecisionResolutionState,
  after: DecisionResolutionState,
): boolean =>
  before.present &&
  after.present &&
  (citationModeOf(before.country) === CITATION_MODE.GRAPH ||
    citationModeOf(after.country) === CITATION_MODE.GRAPH) &&
  !sameStrings(before.citing, after.citing);

type DecisionChange = {
  id: SafeId<"caseLawDecision">;
  before: DecisionResolutionState;
  after: DecisionResolutionState;
};

/**
 * The copy announces its own keys when it retires or returns. While linked,
 * those same keys answer with the canonical decision's date and jurisdiction.
 * Announce that reach too, on both arrival and departure, through both queues.
 */
const changedAliasKeys = (states: readonly DecisionChange[]) => {
  const byId = new Map<string, DecisionChange>(
    states.map((change) => [change.id, change]),
  );
  return states.flatMap(({ id, before, after }) => {
    if (
      !before.present ||
      !after.present ||
      (before.copies.length === 0 && after.copies.length === 0)
    ) {
      return [];
    }
    const beforeIds = new Set(before.copies);
    const afterIds = new Set(after.copies);
    const changes = [];
    for (const copyId of new Set([...beforeIds, ...afterIds])) {
      if (beforeIds.has(copyId) === afterIds.has(copyId)) {
        continue;
      }
      const side = beforeIds.has(copyId) ? "before" : "after";
      const copy = byId.get(copyId)?.[side];
      if (!copy?.present) {
        return panic(
          "An alias change must include its copy in the resolution write",
        );
      }
      const holder = side === "before" ? before : after;
      changes.push({
        decisionId: id,
        state: {
          ...copy,
          country: holder.country,
          decisionDate: holder.decisionDate,
        },
      });
    }
    return changes;
  });
};

/**
 * Queue the changed decisions' identifiers as arrivals, before and after, in
 * one statement. An identifier nothing holds now queues without a decision:
 * every old one of a decision the write deleted, and an old one whose number
 * the decision no longer holds, as when its publisher removed it (the row
 * stays as a tombstone, its identifiers go). The drain then answers what it
 * made ambiguous among the decisions that remain, and the arrival outlives
 * anything that later takes the decision's own arrivals. A country without a
 * declared resolution policy has no citations to answer, so it queues
 * nothing.
 */
const enqueueHolderArrivals = async (
  tx: CitationGraphTransaction,
  {
    changed,
    aliasKeys,
  }: {
    changed: readonly DecisionChange[];
    aliasKeys: ReturnType<typeof changedAliasKeys>;
  },
  reportUndeclared: ReportUndeclaredJurisdiction,
): Promise<void> => {
  const queued = changed.flatMap(({ id, before, after }) => {
    if (!before.present || !after.present) {
      return [
        { decisionId: after.present ? id : null, state: before },
        { decisionId: id, state: after },
      ];
    }
    // An identifier whose number the decision no longer holds under any
    // type is nobody's now: its arrival names no holder, so it outlives
    // whatever later takes the decision's own arrivals (its erasure, or its
    // row's delete) and still revives what that number left ambiguous.
    const kept = new Set(
      after.identifiers.map(({ normalizedValue }) =>
        caseNumberMatchKey(normalizedValue),
      ),
    );
    const departs = ({ normalizedValue }: DecisionIdentifierState) =>
      !kept.has(caseNumberMatchKey(normalizedValue));
    // One the decision still holds, under the same country and date, is the
    // arrival its state after the write already makes.
    const arrivalKey = ({ type, normalizedValue }: DecisionIdentifierState) =>
      JSON.stringify([type, caseNumberMatchKey(normalizedValue)]);
    const announcedAfter = new Set(
      before.country === after.country &&
        before.decisionDate === after.decisionDate
        ? after.identifiers.map(arrivalKey)
        : [],
    );
    return [
      {
        decisionId: null,
        state: { ...before, identifiers: before.identifiers.filter(departs) },
      },
      {
        decisionId: id,
        state: {
          ...before,
          identifiers: before.identifiers.filter(
            (held) => !departs(held) && !announcedAfter.has(arrivalKey(held)),
          ),
        },
      },
      { decisionId: id, state: after },
    ];
  });
  const arrivals: DecisionIdentifiersArrival[] = [];
  const undeclared = new Set<string>();
  for (const { decisionId, state } of [...queued, ...aliasKeys]) {
    if (!state.present) {
      continue;
    }
    if (!isCaseLawJurisdiction(state.country)) {
      undeclared.add(state.country);
      continue;
    }
    arrivals.push({
      decisionId,
      jurisdiction: state.country,
      decisionDate: state.decisionDate,
      identifiers: state.identifiers,
    });
  }
  // A stored country nobody declares a resolution policy for. Loud rather
  // than defaulted: guessing a reach would write cross-border edges on an
  // assumption, and the fix is a declaration, not a fallback.
  await Promise.all(
    [...undeclared].map(async (country) => {
      await reportUndeclared(country);
    }),
  );
  await enqueueCitationArrivals(tx, arrivals);
};

/** Reports a stored country with no resolution policy; its arrivals stay unqueued. */
type ReportUndeclaredJurisdiction = (country: string) => void | Promise<void>;

const reportUndeclaredToLogger: ReportUndeclaredJurisdiction = async (
  country,
) => {
  // Loaded only to report: the logger reads the runtime environment, and
  // migrations, which run without it, load this module.
  const { logger } = await import("@/api/lib/observability/logger");
  logger.error("case_law.citation_resolution.undeclared_jurisdiction", {
    jurisdiction: country,
  });
};

const NOTHING_REOPENED: ReopenedCitations = {
  reopened: 0,
  citationIds: [],
  queuedHosts: 0,
};

/**
 * How a write's changed holders get their resolved citations decided again.
 * `settle`: the first page now, the rest hidden behind the host queue until
 * its drain (a single decision's write). `keep-links`: all of them back to
 * pending, each keeping its link until the walk answers again (a page of
 * decisions, where most links still hold and hiding them would blank them).
 */
type HolderReopen = "settle" | "keep-links";

const invalidate = async <TTx extends CitationGraphTransaction>(
  tx: TTx,
  states: readonly DecisionChange[],
  {
    recordReopened,
    holderReopen,
    reopenReason,
    reportUndeclared,
  }: {
    recordReopened: (tx: TTx, count: number) => void | Promise<void>;
    holderReopen: HolderReopen;
    reopenReason: CitationHostReopenReason;
    reportUndeclared: ReportUndeclaredJurisdiction;
  },
): Promise<ReopenedCitations> => {
  const aliasKeys = changedAliasKeys(states);
  const movedHolders = states.filter(({ before, after }) =>
    holderChanged(before, after),
  );
  // A version's text moves links only within its judgment, so it reopens the
  // links of that judgment's versions and announces nothing: no key or
  // identifier answers differently.
  const versions = await hostsWhoseLinksMayMove(
    tx,
    states.flatMap(({ id, before, after }) =>
      versionChanged(before, after) ? [id] : [],
    ),
  );
  const regrouped = await hostsOfRegroupedRulings(tx, states);
  let reopened = NOTHING_REOPENED;
  if (movedHolders.length > 0 || versions.length > 0 || regrouped.length > 0) {
    // Retract before announcing: the edges resolved here were decided
    // against inputs this decision no longer has, and an arrival never
    // contests the arriving decision's own edges. A removed decision gives
    // its links up at once: no reader follows one to the tombstone, and one
    // no resolver can answer again keeps none.
    const removed = movedHolders.flatMap(({ id, after }) =>
      after.present && !after.isResolvable ? [id] : [],
    );
    const withdrawn = await withdrawCitationsResolvedTo(
      tx,
      removed,
      recordReopened,
    );
    const redecided = [
      ...new Set([
        ...movedHolders.flatMap(({ id, before, after }) =>
          before.present && after.present ? [id] : [],
        ),
        ...versions,
        ...regrouped,
      ]),
    ].filter((id) => !removed.includes(id));
    const incoming =
      holderReopen === "settle"
        ? await reopenCitationsResolvedTo(tx, redecided, {
            reason: reopenReason,
            recordReopened,
          })
        : {
            ...NOTHING_REOPENED,
            reopened: await requeueCitationsResolvedTo(
              tx,
              redecided,
              recordReopened,
            ),
          };
    // Retain both bounds even on departure. Later changes coalesce into
    // a waiting successor without rewinding a partially scanned key.
    await enqueueCitationKeyReopens(
      tx,
      [
        ...movedHolders.flatMap(({ id, before, after }) => [
          { decisionId: id, state: before },
          { decisionId: id, state: after },
        ]),
        ...aliasKeys,
      ].flatMap(({ decisionId, state }) =>
        state.present &&
        state.citationKey !== null &&
        isCaseLawJurisdiction(state.country)
          ? [
              {
                decisionId,
                citationKey: state.citationKey,
                jurisdiction: state.country,
                decisionDate: state.decisionDate,
              },
            ]
          : [],
      ),
    );
    // What the cap leaves of the withdrawn ones is pending without a link,
    // which the walk reads.
    await settleReopenedCitations(tx, [incoming, withdrawn]);
    reopened = {
      reopened: incoming.reopened + withdrawn.reopened,
      citationIds: [...incoming.citationIds, ...withdrawn.citationIds],
      queuedHosts: incoming.queuedHosts,
    };
  }
  await enqueueHolderArrivals(
    tx,
    {
      changed: states.filter(
        ({ before, after }) =>
          holderChanged(before, after) || identifiersChanged(before, after),
      ),
      aliasKeys,
    },
    reportUndeclared,
  );
  await reopenCitationsFrom(
    tx,
    states.flatMap(({ id, before, after }) =>
      citingChanged(before, after) ? [id] : [],
    ),
  );
  return reopened;
};

/** What a resolution write returned, and the citations it reopened. */
export type DecisionResolutionWritten<T> = {
  value: T;
  /** Citations decided again or queued because the write changed them. */
  reopened: ReopenedCitations;
};

/**
 * What a write does to the inputs the citation statistics count a stored
 * decision by (`citation-statistics` in `CASE_LAW_DECISION_INPUTS`).
 * `may-change`: the caller holds the decisions with their neighbours. `kept`:
 * the write sets none of them, or deletes the row, whose own trigger takes
 * the neighbours. It is held to by the values before and after the write, so
 * one that sets an input and sets it back is not seen.
 */
export type CountedInputsWrite = "may-change" | "kept";

type WriteDecisionResolutionOptions<TTx> = {
  /** `may-change` by default. */
  countedInputs?: CountedInputsWrite;
  /**
   * Records the reopened count in the write's transaction; by default as a
   * citation reopen run of its own. A caller with its own run record counts
   * it there instead.
   */
  recordReopened?: (tx: TTx, count: number) => void | Promise<void>;
  /** `settle` by default; see `HolderReopen`. */
  holderReopen?: HolderReopen;
  /** Why the holders' citations are decided again; `identity-moved` by default. */
  reopenReason?: CitationHostReopenReason;
  /**
   * Reports a written decision whose country declares no resolution policy;
   * the app logger by default. A caller that reports such rows itself, as the
   * migrate task must without the app environment, passes its own.
   */
  reportUndeclaredJurisdiction?: ReportUndeclaredJurisdiction;
};

/**
 * Run a write that may change what resolution reads about `decisionIds`, and
 * invalidate what it changed. The write returns the decisions it touched
 * (from its `RETURNING`); one outside `decisionIds` panics. One decision or a
 * set-based chunk of them costs the same statements: a snapshot before, one
 * after, and one invalidation over every decision that changed.
 */
export const writeDecisionResolution = async <
  TTx extends CitationGraphTransaction,
  T,
>(
  tx: TTx,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  write: (
    tx: DecisionResolutionWriteTransaction<TTx>,
  ) => Promise<{ value: T; written: WrittenDecisions }>,
  {
    countedInputs = "may-change",
    recordReopened = recordCitationReopenRun,
    holderReopen = "settle",
    reopenReason = "identity-moved",
    reportUndeclaredJurisdiction = reportUndeclaredToLogger,
  }: WriteDecisionResolutionOptions<TTx> = {},
): Promise<DecisionResolutionWritten<T>> => {
  if (isResolutionWriteOpen(tx)) {
    return panic(
      "A decision resolution write is already open on this transaction; declare every decision in it",
    );
  }
  const declared = [...new Set(decisionIds)];
  if (declared.length === 0) {
    const outcome = await openWrite(tx, write);
    refuseUndeclared(outcome.written, declared);
    return { value: outcome.value, reopened: NOTHING_REOPENED };
  }
  const { states: before } = await readStates(tx, declared);
  const unlocked = declared.filter(
    (id) =>
      before.get(id)?.present === true && !holdsDecisionNeighbourRows(tx, id),
  );
  // Before the write: its statistics trigger would take the neighbours' locks
  // out of order, and could wait in a circle before a later check ran.
  if (countedInputs === "may-change" && unlocked.length > 0) {
    return panic(
      `Lock decisions ${unlocked.join(", ")} with their neighbours (lockCaseLawDecisionRowsForRemoval) before a write that may change what their citation statistics count`,
    );
  }
  const outcome = await openWrite(tx, write);
  refuseUndeclared(outcome.written, declared);
  // The role as the invalidation will run, after whatever the write did.
  const { states: after, ingestionRole } = await readStates(tx, declared);
  const changed = unlocked.filter((id) =>
    statisticsChanged(
      before.get(id) ?? { present: false },
      after.get(id) ?? { present: false },
    ),
  );
  if (changed.length > 0) {
    return panic(
      `The write declared that it keeps what the citation statistics count decisions ${changed.join(", ")} by, and changed it`,
    );
  }
  const run = async () =>
    await invalidate(
      tx,
      declared.map((id) => ({
        id,
        before: before.get(id) ?? panic(`No snapshot for decision ${id}`),
        after: after.get(id) ?? panic(`No snapshot for decision ${id}`),
      })),
      {
        recordReopened,
        holderReopen,
        reopenReason,
        reportUndeclared: reportUndeclaredJurisdiction,
      },
    );
  // The arrival and host queues admit only the ingestion role. A writer on
  // the owner's connection (a maintenance script) takes it for the
  // invalidation alone; the ingestion path already holds it and pays nothing.
  const reopened = ingestionRole ? await run() : await asIngestionRole(tx, run);
  return { value: outcome.value, reopened };
};

/** The transactions with a resolution write open on them now. */
const openResolutionWrites = new WeakSet<object>();

const isResolutionWriteOpen = <TTx extends CitationGraphTransaction>(
  tx: TTx,
): tx is DecisionResolutionWriteTransaction<TTx> =>
  openResolutionWrites.has(tx);

const openWrite = async <TTx extends CitationGraphTransaction, T>(
  tx: TTx,
  write: (
    tx: DecisionResolutionWriteTransaction<TTx>,
  ) => Promise<{ value: T; written: WrittenDecisions }>,
) => {
  openResolutionWrites.add(tx);
  if (!isResolutionWriteOpen(tx)) {
    return panic("The decision resolution write was not recorded as open");
  }
  return await write(tx).finally(() => {
    openResolutionWrites.delete(tx);
  });
};

const refuseUndeclared = (
  written: WrittenDecisions,
  declared: readonly SafeId<"caseLawDecision">[],
): void => {
  const undeclared = [...written].filter((id) => !declared.includes(id));
  if (undeclared.length > 0) {
    panic(
      `A decision resolution write touched undeclared decisions ${undeclared.join(", ")}`,
    );
  }
};

/** The decisions a write's `RETURNING` reported. */
export const writtenDecisions = (
  rows: readonly { id: SafeId<"caseLawDecision"> }[],
): WrittenDecisions => new Set(rows.map(({ id }) => id));
