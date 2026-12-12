import { panic } from "better-result";
import { and, eq, getColumns, inArray, not, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
import type {
  CzechDeclinedDecisionJudge,
  DecisionJudgeInput,
  PrintedDecisionJudge,
} from "@stll/case-law-ingestion-core/ingestion-types";

import {
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawJudges,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { matchCzechDeclinedName } from "@/api/handlers/case-law/judges/czech-declined-name";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import type { SafeId } from "@/api/lib/branded-types";
import { replayRawWrite, replayWrite } from "@/api/lib/case-law/replay-write";
import { executedRows } from "@/api/lib/db/executed-rows";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The query surface each write needs, structurally: the ingestion pipeline
 * passes its transaction and the roster import its own handle, and neither
 * has to be the other.
 */
type DecisionJudgeWriter = Pick<Transaction, "delete" | "insert" | "select">;

type StatementRunner = {
  execute: (query: SQLWrapper) => PromiseLike<unknown>;
};

type ReplaceDecisionJudgesOptions = {
  decisionId: SafeId<"caseLawDecision">;
  judges: readonly DecisionJudgeInput[];
};

type DecisionCourt = {
  country: string;
  court: string;
};

type DecisionJudgeRow<Name extends string> =
  typeof caseLawDecisionJudges.$inferInsert & { nameAsPrinted: Name };

type PrintedJudge<Name extends string> = Omit<
  PrintedDecisionJudge,
  "nameAsPrinted"
> & {
  nameAsPrinted: Name;
};

/**
 * A judge with the key their row is stored under: the printed name's own, or
 * for a declined name the roster row it resolved to, which is then known.
 */
type KeyedDecisionJudge<Name extends string = string> = {
  role: DecisionJudgeRole;
  nameAsPrinted: Name;
  nameKey: string;
  judgeId: SafeId<"caseLawJudge"> | null;
};

/**
 * The decision's rows, keyed and positioned.
 *
 * `(decision_id, role, name_key)` is the primary key, so one name printed
 * twice in a role is one row: the second mention says nothing the first did
 * not. That is also how a rapporteur both the record card and the opening
 * sentence name stays one row. Position is the order within the role, as
 * printed.
 */
const decisionJudgeRows = <Name extends string>(
  decisionId: SafeId<"caseLawDecision">,
  judges: readonly KeyedDecisionJudge<Name>[],
): DecisionJudgeRow<Name>[] => {
  const rows = new Map<string, DecisionJudgeRow<Name>>();
  const nextPosition = new Map<DecisionJudgeRole, number>();

  for (const { role, nameAsPrinted, nameKey, judgeId } of judges) {
    if (nameKey === "") {
      continue;
    }
    const identity = `${role}:${nameKey}`;
    if (rows.has(identity)) {
      continue;
    }
    const position = nextPosition.get(role) ?? 0;
    nextPosition.set(role, position + 1);
    rows.set(identity, {
      decisionId,
      judgeId,
      nameAsPrinted,
      nameKey,
      role,
      position,
    });
  }

  return [...rows.values()].toSorted((left, right) => {
    if (left.role === right.role) {
      return left.position - right.position;
    }
    return left.role < right.role ? -1 : 1;
  });
};

/** PostgreSQL counts a varchar's width in characters, not UTF-16 units. */
const fitsColumn = (
  column: { length: number | undefined; name: string },
  value: string,
): boolean =>
  Array.from(value).length <=
  (column.length ?? panic(`Column ${column.name} states no width`));

/**
 * The judge a printed name states, or none where the text is longer than a
 * stored name can be. Such text is left out whole, never cut to a name the
 * publisher did not print; the decision's raw record still holds it.
 */
const keyedPrintedJudge = <Name extends string>({
  role,
  nameAsPrinted,
}: PrintedJudge<Name>): KeyedDecisionJudge<Name>[] => {
  const columns = getColumns(caseLawDecisionJudges);
  const nameKey = judgeNameKey(nameAsPrinted);
  return fitsColumn(columns.nameAsPrinted, nameAsPrinted) &&
    fitsColumn(columns.nameKey, nameKey)
    ? [{ role, nameAsPrinted, nameKey, judgeId: null }]
    : [];
};

/** The printed statements a stored bench exposes in role and position order. */
export const printedDecisionJudgesForStorage = <Name extends string>(
  decisionId: SafeId<"caseLawDecision">,
  judges: readonly (PrintedJudge<Name> | CzechDeclinedDecisionJudge)[],
): PrintedJudge<Name>[] | null => {
  if (
    !judges.every(
      (judge): judge is PrintedJudge<Name> =>
        judge.czechDeclinedName === undefined,
    )
  ) {
    return null;
  }
  return decisionJudgeRows(decisionId, judges.flatMap(keyedPrintedJudge)).map(
    ({ role, nameAsPrinted }) => ({ role, nameAsPrinted }),
  );
};

const readDecisionCourt = async (
  tx: DecisionJudgeWriter,
  decisionId: SafeId<"caseLawDecision">,
): Promise<DecisionCourt> => {
  const [decision] = await tx
    .select({
      country: caseLawDecisions.country,
      court: caseLawDecisions.court,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId))
    .limit(1);

  return (
    decision ??
    panic(`Decision ${decisionId} has no row to take its judges' court from`)
  );
};

const rosterIdsByNameKey = async (
  tx: DecisionJudgeWriter,
  { country, court }: DecisionCourt,
  nameKeys: readonly string[],
): Promise<Map<string, SafeId<"caseLawJudge">>> => {
  const roster = await tx
    .select({ id: caseLawJudges.id, nameKey: caseLawJudges.nameKey })
    .from(caseLawJudges)
    .where(
      and(
        eq(caseLawJudges.country, country),
        eq(caseLawJudges.court, court),
        inArray(caseLawJudges.nameKey, [...nameKeys]),
      ),
    );

  return new Map(roster.map(({ id, nameKey }) => [nameKey, id]));
};

const courtRoster = async (
  tx: DecisionJudgeWriter,
  { country, court }: DecisionCourt,
) =>
  await tx
    .select({
      id: caseLawJudges.id,
      fullName: caseLawJudges.fullName,
      nameKey: caseLawJudges.nameKey,
    })
    .from(caseLawJudges)
    .where(
      and(eq(caseLawJudges.country, country), eq(caseLawJudges.court, court)),
    );

/**
 * Each judge keyed for storage, declined names resolved against the court's
 * roster. A declined name is shown under the roster's name for the person,
 * never as the sentence declined it, so one the roster cannot place is left
 * out and reported rather than stored.
 */
const keyedJudges = async (
  tx: DecisionJudgeWriter,
  decisionCourt: DecisionCourt,
  { decisionId, judges }: ReplaceDecisionJudgesOptions,
): Promise<KeyedDecisionJudge[]> => {
  const roster = judges.some((judge) => judge.czechDeclinedName !== undefined)
    ? await courtRoster(tx, decisionCourt)
    : [];

  return judges.flatMap((judge): KeyedDecisionJudge[] => {
    if (judge.czechDeclinedName === undefined) {
      const keyed = keyedPrintedJudge(judge);
      if (keyed.length === 0) {
        logger.warn("case_law.judge_unstorable", {
          country: decisionCourt.country,
          court: decisionCourt.court,
          decisionId,
          role: judge.role,
          textLength: judge.nameAsPrinted.length,
        });
      }
      return keyed;
    }
    const match = matchCzechDeclinedName(judge.czechDeclinedName, roster);
    switch (match.type) {
      case "matched":
        return [
          {
            role: judge.role,
            nameAsPrinted: match.judge.fullName,
            nameKey: match.judge.nameKey,
            judgeId: match.judge.id,
          },
        ];
      case "unmatched":
      case "ambiguous":
        logger.warn("case_law.judge_unmatched", {
          country: decisionCourt.country,
          court: decisionCourt.court,
          judgeKey: judgeNameKey(judge.czechDeclinedName),
          match: match.type,
        });
        return [];
      default: {
        match satisfies never;
        return panic(`Unhandled declined-name match: ${String(match)}`);
      }
    }
  });
};

/**
 * Replace the judges a decision names, inside the caller's transaction.
 *
 * A printed name is stored whether or not the court's roster has been
 * imported: an unmatched one keeps `judge_id` null and is linked by
 * {@link relinkUnmatchedDecisionJudgesPage} once the roster arrives. A declined
 * name is stored only once the roster places it (see {@link keyedJudges}), and
 * text too long to be a stored name is left out. Either
 * miss is reported, never swallowed: a court whose names never match is a
 * parser or roster defect, and silence is what would hide it.
 */
export const replaceDecisionJudges = async (
  tx: DecisionJudgeWriter,
  { decisionId, judges }: ReplaceDecisionJudgesOptions,
): Promise<void> => {
  // audit: skip - public case-law judge attributions contain no workspace data
  if (judges.length === 0) {
    await tx
      .delete(caseLawDecisionJudges)
      .where(eq(caseLawDecisionJudges.decisionId, decisionId));
    return;
  }
  const decisionCourt = await readDecisionCourt(tx, decisionId);
  const rows = decisionJudgeRows(
    decisionId,
    await keyedJudges(tx, decisionCourt, { decisionId, judges }),
  );
  const unlinked = rows.filter(({ judgeId }) => judgeId === null);
  const rosterIds = await rosterIdsByNameKey(
    tx,
    decisionCourt,
    unlinked.map(({ nameKey }) => nameKey),
  );

  for (const row of unlinked) {
    const judgeId = rosterIds.get(row.nameKey);
    if (judgeId === undefined) {
      // `judgeKey`, not `nameKey`: the logger drops attribute keys that read
      // as free text (`name` among them) before they are shipped.
      logger.warn("case_law.judge_unmatched", {
        country: decisionCourt.country,
        court: decisionCourt.court,
        judgeKey: row.nameKey,
      });
      continue;
    }
    row.judgeId = judgeId;
  }

  // Keep existing keys so unchanged attributions retain their row versions.
  await tx
    .delete(caseLawDecisionJudges)
    .where(
      and(
        eq(caseLawDecisionJudges.decisionId, decisionId),
        rows.length === 0
          ? undefined
          : not(
              or(
                ...rows.map(({ role, nameKey }) =>
                  and(
                    eq(caseLawDecisionJudges.role, role),
                    eq(caseLawDecisionJudges.nameKey, nameKey),
                  ),
                ),
              ) ?? panic("Retained judge keys require at least one row"),
            ),
      ),
    );
  if (rows.length === 0) {
    return;
  }
  await tx
    .insert(caseLawDecisionJudges)
    .values(rows)
    .onConflictDoUpdate({
      target: [
        caseLawDecisionJudges.decisionId,
        caseLawDecisionJudges.role,
        caseLawDecisionJudges.nameKey,
      ],
      ...replayWrite(caseLawDecisionJudges, {
        judgeId: sql`excluded.judge_id`,
        nameAsPrinted: sql`excluded.name_as_printed`,
        position: sql`excluded.position`,
      }),
    });
};

type RelinkUnmatchedDecisionJudgesPageOptions = DecisionCourt & {
  /** The last decision a previous page covered; `null` starts the walk. */
  after: SafeId<"caseLawDecision"> | null;
  /** How many decisions this page covers. */
  size: number;
};

export type RelinkUnmatchedDecisionJudgesPage = {
  linked: number;
  /** The last decision this page covered, the next page's `after`. */
  cursor: SafeId<"caseLawDecision"> | null;
  done: boolean;
};

/**
 * Link the names a roster import has just made matchable, one page of
 * decisions at a time.
 *
 * Runs after a roster import; the court is the one that was imported, and a
 * decision's court is the decision's own, so a name shared with another
 * court's judge stays unmatched. Only names the roster holds are candidates,
 * which the unmatched-name index answers directly.
 *
 * A page is bounded by decisions, not rows, so every row of a decision is
 * settled in the page that names it and the keyset cursor never splits one.
 * The cursor, not the shrinking candidate set, ends the walk: a name another
 * court's decision shares with this roster stays unmatched and would
 * otherwise be read again by every page.
 */
export const relinkUnmatchedDecisionJudgesPage = async (
  db: StatementRunner,
  { country, court, after, size }: RelinkUnmatchedDecisionJudgesPageOptions,
): Promise<RelinkUnmatchedDecisionJudgesPage> => {
  // audit: skip — relinks derived public case-law judge attributions
  const result = await replayRawWrite({
    table: caseLawDecisionJudges,
    alias: "dj",
    values: { judgeId: sql`j.id` },
    operation: { kind: "update", from: sql`page, ${caseLawJudges} AS j` },
    predicate: sql`dj.decision_id = page.decision_id
         AND dj.judge_id IS NULL
         AND dj.name_key = j.name_key
         AND j.country = ${country}
         AND j.court = ${court}`,
    ctes: [
      {
        name: "page",
        query: sql`
      SELECT DISTINCT dj.decision_id
        FROM ${caseLawDecisionJudges} AS dj
        JOIN ${caseLawDecisions} AS d ON d.id = dj.decision_id
       WHERE dj.judge_id IS NULL
         AND dj.name_key IN (
           SELECT j.name_key FROM ${caseLawJudges} AS j
            WHERE j.country = ${country} AND j.court = ${court}
         )
         AND d.country = ${country} AND d.court = ${court}
         ${after === null ? sql`` : sql`AND dj.decision_id > ${after}`}
       ORDER BY dj.decision_id LIMIT ${size}
    `,
      },
    ],
    result: {
      kind: "query",
      name: "linked",
      columns: sql`1`,
      query: sql`
      SELECT (SELECT count(*) FROM page)::int AS covered,
             (SELECT count(*) FROM linked)::int AS linked,
             (SELECT max(decision_id::text) FROM page) AS last
    `,
    },
  }).execute({ kind: "drizzle", connection: db });

  const [row] = executedRows(result);
  if (
    !isRecord(row) ||
    typeof row["covered"] !== "number" ||
    typeof row["linked"] !== "number" ||
    !(row["last"] === null || typeof row["last"] === "string")
  ) {
    return panic("Decision judge relink page returned an invalid row");
  }

  return {
    linked: row["linked"],
    cursor:
      row["last"] === null
        ? after
        : brandPersistedCaseLawDecisionId(row["last"]),
    done: row["covered"] < size,
  };
};
