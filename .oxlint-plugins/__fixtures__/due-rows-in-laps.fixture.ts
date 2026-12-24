// Passive regression fixture for `due-rows-in-laps/due-rows-in-laps`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

type Query = {
  where: (condition: unknown) => Query;
  limit: (rows: number) => Query;
};

declare const select: () => Query;
declare const lte: (column: unknown, value: unknown) => unknown;
declare const readCursorPage: (query: Query, options: unknown) => unknown;
declare const uploads: { expiresAt: Date; nextAttemptAt: Date };
declare const sql: (parts: TemplateStringsArray) => unknown;

const PAGE = 50;
const expired = () => lte(uploads.expiresAt, sql`now()`);

// --- Flagged: rows that stay due fill every run ---
// oxlint-disable-next-line due-rows-in-laps/due-rows-in-laps
export const direct = select().where(lte(uploads.expiresAt, sql`now()`)).limit(PAGE);

// oxlint-disable-next-line due-rows-in-laps/due-rows-in-laps
export const named = readCursorPage(select().where(expired()), { limit: PAGE });

// --- Allowed ---
const attemptable = lte(uploads.nextAttemptAt, sql`now()`);
// expect-clean: due-rows-in-laps/due-rows-in-laps
export const later = select().where(attemptable).limit(PAGE);

// due-rows: the same statement deletes every row it reads
// expect-clean: due-rows-in-laps/due-rows-in-laps
export const reasoned = select().where(expired()).limit(PAGE);

// expect-clean: due-rows-in-laps/due-rows-in-laps
export const single = select().where(expired()).limit(1);
