import { panic, Result } from "better-result";
import { and, inArray, isNull, sql } from "drizzle-orm";

import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
import type {
  CzechDeclinedDecisionJudge,
  DecisionJudgeInput,
  PrintedDecisionJudge,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { BackfillLockWaitError } from "@stll/db-load-gate/backfill-pass";

import {
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawJudges,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { matchCzechDeclinedName } from "@/api/handlers/case-law/judges/czech-declined-name";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import type { SafeId } from "@/api/lib/branded-types";
import { judgeNameStorage } from "@/api/lib/case-law/judge-name-storage";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  savedDecisionId,
  type SavedDecisionState,
  savedSatelliteInsert,
  savedSatelliteRows,
} from "@/api/lib/case-law/saved-decision-state";
import { lockCaseLawDecisionWalkPage } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { jsonbParameter } from "@/api/lib/db/incoming-rows";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The query surface each write needs, structurally: the ingestion pipeline
 * passes its transaction and the roster import its own handle, and neither
 * has to be the other.
 */
type DecisionJudgeWriter = Pick<Transaction, "delete" | "insert" | "select">;

/** Rows per insert: one statement binds at most 65,535 parameters. */
const JUDGE_INSERT_BATCH = 2000;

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

/** The judge a printed name states, or none where it is no storable name. */
const keyedPrintedJudge = <Name extends string>({
  role,
  nameAsPrinted,
}: PrintedJudge<Name>): KeyedDecisionJudge<Name>[] => {
  const storage = judgeNameStorage(nameAsPrinted);
  return storage.type === "storable"
    ? [{ role, nameAsPrinted, nameKey: storage.nameKey, judgeId: null }]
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

/** The court each decision's row names, whose roster its judges are keyed to. */
const readDecisionCourts = async (
  tx: DecisionJudgeWriter,
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => {
  const rows =
    decisionIds.length === 0
      ? []
      : await tx
          .select({
            id: caseLawDecisions.id,
            country: caseLawDecisions.country,
            court: caseLawDecisions.court,
          })
          .from(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, [...decisionIds]));
  const courts = new Map(rows.map(({ id, ...court }) => [id, court]));
  return (decisionId: SafeId<"caseLawDecision">): DecisionCourt =>
    courts.get(decisionId) ??
    panic(`Decision ${decisionId} has no row to take its judges' court from`);
};

const courtKey = ({ country, court }: DecisionCourt): string =>
  JSON.stringify([country, court]);

const rosterKey = ({
  nameKey,
  ...court
}: DecisionCourt & { nameKey: string }): string =>
  JSON.stringify([courtKey(court), nameKey]);

/** The roster's judge for each name key, under the court it was asked for. */
const rosterIdsByKey = async (
  tx: DecisionJudgeWriter,
  names: readonly (DecisionCourt & { nameKey: string })[],
): Promise<Map<string, SafeId<"caseLawJudge">>> => {
  if (names.length === 0) {
    return new Map();
  }
  const wanted = [
    ...new Map(names.map((name) => [rosterKey(name), name])).values(),
  ];
  const roster = await tx
    .select({
      id: caseLawJudges.id,
      country: caseLawJudges.country,
      court: caseLawJudges.court,
      nameKey: caseLawJudges.nameKey,
    })
    .from(caseLawJudges)
    .where(
      sql`(${caseLawJudges.country}, ${caseLawJudges.court}, ${caseLawJudges.nameKey}) IN (
        SELECT wanted.country, wanted.court, wanted."nameKey"
          FROM jsonb_to_recordset(${jsonbParameter(wanted)})
            AS wanted(country text, court text, "nameKey" text))`,
    );

  return new Map(roster.map(({ id, ...name }) => [rosterKey(name), id]));
};

type CourtRoster = {
  id: SafeId<"caseLawJudge">;
  fullName: string;
  nameKey: string;
}[];

/** The whole roster of each court asked for, in one read; a court without one has an empty roster. */
const courtRosters = async (
  tx: DecisionJudgeWriter,
  courts: readonly DecisionCourt[],
): Promise<ReadonlyMap<string, CourtRoster>> => {
  const wanted = new Map(courts.map((court) => [courtKey(court), court]));
  const rosters = new Map<string, CourtRoster>(
    [...wanted.keys()].map((key) => [key, []]),
  );
  if (wanted.size === 0) {
    return rosters;
  }
  const judges = await tx
    .select({
      id: caseLawJudges.id,
      country: caseLawJudges.country,
      court: caseLawJudges.court,
      fullName: caseLawJudges.fullName,
      nameKey: caseLawJudges.nameKey,
    })
    .from(caseLawJudges)
    .where(
      sql`(${caseLawJudges.country}, ${caseLawJudges.court}) IN (
        SELECT wanted.country, wanted.court
          FROM jsonb_to_recordset(${jsonbParameter([...wanted.values()])})
            AS wanted(country text, court text))`,
    );
  for (const { country, court, ...judge } of judges) {
    const roster =
      rosters.get(courtKey({ country, court })) ??
      panic("A roster read answers only for the courts it was asked for");
    roster.push(judge);
  }
  return rosters;
};

const hasDeclinedName = ({ judges }: ReplaceDecisionJudgesOptions): boolean =>
  judges.some((judge) => judge.czechDeclinedName !== undefined);

/**
 * Each judge keyed for storage, declined names resolved against the court's
 * roster. A declined name is shown under the roster's name for the person,
 * never as the sentence declined it, so one the roster cannot place is left
 * out and reported rather than stored.
 */
const keyedJudges = (
  { decisionId, judges }: ReplaceDecisionJudgesOptions,
  decisionCourt: DecisionCourt,
  roster: CourtRoster | undefined,
): KeyedDecisionJudge[] =>
  judges.flatMap((judge): KeyedDecisionJudge[] => {
    if (judge.czechDeclinedName === undefined) {
      const storage = judgeNameStorage(judge.nameAsPrinted);
      if (storage.type === "overlong") {
        logger.warn("case_law.judge_unstorable", {
          country: decisionCourt.country,
          court: decisionCourt.court,
          decisionId,
          role: judge.role,
          characters: storage.characters,
          keyCharacters: storage.keyCharacters,
        });
        return [];
      }
      return [{ ...judge, nameKey: storage.nameKey, judgeId: null }];
    }
    const match = matchCzechDeclinedName(
      judge.czechDeclinedName,
      roster ?? panic("A declined name is resolved against its court's roster"),
    );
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

/** Replace the judges one decision names ({@link replaceJudgesOfDecisions}). */
export const replaceDecisionJudges = async (
  tx: DecisionJudgeWriter,
  decision: ReplaceDecisionJudgesOptions,
): Promise<void> => {
  await replaceJudgesOfDecisions(tx, [decision]);
};

/**
 * Replace the judges each decision names, inside the caller's transaction:
 * the same few statements for one decision or a chunk of them. The caller
 * holds the decision rows, or inserted them: a judge row is never waited for.
 *
 * A printed name is stored whether or not the court's roster has been
 * imported: an unmatched one keeps `judge_id` null and is linked by
 * {@link relinkUnmatchedDecisionJudgesPage} once the roster arrives. A declined
 * name is stored only once the roster places it (see {@link keyedJudges}), and
 * text too long to be a stored name is left out. Either
 * miss is reported, never swallowed: a court whose names never match is a
 * parser or roster defect, and silence is what would hide it.
 */
export const replaceJudgesOfDecisions = async (
  tx: DecisionJudgeWriter,
  decisions: readonly ReplaceDecisionJudgesOptions[],
): Promise<void> => {
  // audit: skip - public case-law judge attributions contain no workspace data
  if (decisions.length === 0) {
    return;
  }
  const naming = decisions.filter(({ judges }) => judges.length > 0);
  const courtOf = await readDecisionCourts(
    tx,
    naming.map(({ decisionId }) => decisionId),
  );
  const rosters = await courtRosters(
    tx,
    naming.filter(hasDeclinedName).map(({ decisionId }) => courtOf(decisionId)),
  );
  const rows = naming.flatMap((decision) => {
    const decisionCourt = courtOf(decision.decisionId);
    return decisionJudgeRows(
      decision.decisionId,
      keyedJudges(
        decision,
        decisionCourt,
        rosters.get(courtKey(decisionCourt)),
      ),
    );
  });
  const unlinked = rows.filter(({ judgeId }) => judgeId === null);
  const rosterIds = await rosterIdsByKey(
    tx,
    unlinked.map(({ decisionId, nameKey }) => ({
      ...courtOf(decisionId),
      nameKey,
    })),
  );

  for (const row of unlinked) {
    const decisionCourt = courtOf(row.decisionId);
    const judgeId = rosterIds.get(
      rosterKey({ ...decisionCourt, nameKey: row.nameKey }),
    );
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

  const kept = rows.map(({ decisionId, role, nameKey }) => ({
    decisionId,
    role,
    nameKey,
  }));
  // Keep existing keys so unchanged attributions retain their row versions.
  await tx.delete(caseLawDecisionJudges).where(
    and(
      inArray(
        caseLawDecisionJudges.decisionId,
        decisions.map(({ decisionId }) => decisionId),
      ),
      kept.length === 0
        ? undefined
        : sql`NOT EXISTS (
              SELECT 1 FROM jsonb_to_recordset(${jsonbParameter(kept)})
                AS kept("decisionId" uuid, role text, "nameKey" text)
               WHERE kept."decisionId" = ${caseLawDecisionJudges.decisionId}
                 AND kept.role = ${caseLawDecisionJudges.role}
                 AND kept."nameKey" = ${caseLawDecisionJudges.nameKey})`,
    ),
  );
  for (const batch of chunkItems(rows, JUDGE_INSERT_BATCH)) {
    await tx
      .insert(caseLawDecisionJudges)
      .values(batch)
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
  }
};

/**
 * Link the judges these decisions already store to the roster of the court
 * their rows name now, for a decision whose court changed while what was
 * read of it names no judges. The printed names are the decision's own and
 * stay; a judge the new court's roster does not hold is left unlinked, for
 * its next import to match. The caller holds the decision rows.
 */
export const relinkJudgesToDecisionCourtTx = async (
  tx: Pick<Transaction, "update">,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<void> => {
  if (decisionIds.length === 0) {
    return;
  }
  const relinked = replayWrite(caseLawDecisionJudges, {
    judgeId: sql`(
      SELECT j.id
        FROM ${caseLawDecisions} AS d
        JOIN ${caseLawJudges} AS j ON j.country = d.country AND j.court = d.court
       WHERE d.id = ${caseLawDecisionJudges.decisionId}
         AND j.name_key = ${caseLawDecisionJudges.nameKey})`,
  });
  // audit: skip - relinks derived public case-law judge attributions
  await tx
    .update(caseLawDecisionJudges)
    .set(relinked.set)
    .where(
      and(
        relinked.setWhere,
        inArray(caseLawDecisionJudges.decisionId, [...decisionIds]),
      ),
    );
};

/**
 * Write each decision's saved judges back in place of the ones it stores. A
 * judge keeps its roster entry while there is one; else it is linked as an
 * import would link it now, to the court the decision's row names. The caller
 * holds the decision rows and has written them.
 */
export const restoreJudgesOfDecisionsTx = async (
  tx: Pick<Transaction, "delete" | "execute">,
  states: readonly SavedDecisionState[],
): Promise<void> => {
  if (states.length === 0) {
    return;
  }
  // audit: skip - public case-law judge attributions contain no workspace data
  await tx.delete(caseLawDecisionJudges).where(
    inArray(
      caseLawDecisionJudges.decisionId,
      states.map(({ decisionId }) => decisionId),
    ),
  );
  const { relation, column } = savedSatelliteRows(states, "judges");
  const { columns, values } = savedSatelliteInsert("judges", {
    judgeId: sql`coalesce(
      (SELECT j.id FROM ${caseLawJudges} AS j WHERE j.id = ${column("judgeId")}),
      (SELECT j.id
         FROM ${caseLawDecisions} AS d
         JOIN ${caseLawJudges} AS j ON j.country = d.country AND j.court = d.court
        WHERE d.id = ${savedDecisionId} AND j.name_key = ${column("nameKey")}))`,
  });
  // audit: skip - public case-law judge attributions contain no workspace data
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisionJudges} (${columns})
    SELECT ${values} FROM ${relation}
  `);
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
 *
 * The page holds its decision rows before it writes their judges, as every
 * writer of a stored decision's judges does. It never waits for one: the page
 * ends before the first decision another writer holds, where the next one
 * begins. A page that begins at a held one answers `BackfillLockWaitError`,
 * which the pass counts against its lock wait bound. The update reads the
 * decision's court again: a decision that moved to another court since the
 * page was read is linked by whoever moved it.
 */
export const relinkUnmatchedDecisionJudgesPage = async (
  tx: Pick<Transaction, "execute" | "update">,
  { country, court, after, size }: RelinkUnmatchedDecisionJudgesPageOptions,
): Promise<
  Result<RelinkUnmatchedDecisionJudgesPage, BackfillLockWaitError>
> => {
  const page = executedRows(
    await tx.execute(sql`
      SELECT DISTINCT dj.decision_id AS id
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
    `),
  ).map((row) =>
    isRecord(row) && typeof row["id"] === "string"
      ? { id: brandPersistedCaseLawDecisionId(row["id"]) }
      : panic("Decision judge relink page returned an invalid row"),
  );
  const locked = await lockCaseLawDecisionWalkPage({
    tx,
    page,
    writes: () => true,
  });
  if (locked.type === "held") {
    return Result.err(
      new BackfillLockWaitError({
        message: "Another writer holds the next decision to relink",
        relation: "case_law_decisions",
        cause: null,
      }),
    );
  }
  const walked = locked.rows.map(({ id }) => id);
  const done = page.length < size && walked.length === page.length;
  const last = walked.at(-1);
  if (last === undefined) {
    return Result.ok({ linked: 0, cursor: after, done });
  }
  const relinked = replayWrite(caseLawDecisionJudges, {
    judgeId: sql`(
      SELECT j.id
        FROM ${caseLawDecisions} AS d
        JOIN ${caseLawJudges} AS j ON j.country = d.country AND j.court = d.court
       WHERE d.id = ${caseLawDecisionJudges.decisionId}
         AND d.country = ${country} AND d.court = ${court}
         AND j.name_key = ${caseLawDecisionJudges.nameKey})`,
  });
  // audit: skip — relinks derived public case-law judge attributions
  const linked = await tx
    .update(caseLawDecisionJudges)
    .set(relinked.set)
    .where(
      and(
        relinked.setWhere,
        inArray(caseLawDecisionJudges.decisionId, walked),
        isNull(caseLawDecisionJudges.judgeId),
      ),
    )
    .returning({ decisionId: caseLawDecisionJudges.decisionId });

  return Result.ok({ linked: linked.length, cursor: last, done });
};
