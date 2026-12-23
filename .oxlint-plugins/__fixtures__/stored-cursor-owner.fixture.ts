// Passive regression fixture for `stored-cursor-owner/stored-cursor-owner`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

type Job = { payload: Record<string, unknown> | null };

declare const job: Job;
declare const v: { parse: (schema: unknown, value: unknown) => unknown };
declare const readStoredCursor: (owner: unknown, options: unknown) => unknown;

// --- Flagged: the cursor has its own reader ---
// oxlint-disable-next-line stored-cursor-owner/stored-cursor-owner
export const direct = job.payload?.["cursor"];

// oxlint-disable-next-line stored-cursor-owner/stored-cursor-owner
export const parsed = v.parse({}, job.payload ?? {});

// --- Allowed ---
// expect-clean: stored-cursor-owner/stored-cursor-owner
export const owned = readStoredCursor(job, { stored: job.payload?.["cursor"] });

// stored-cursor: a new lap would forget the rows set aside
// expect-clean: stored-cursor-owner/stored-cursor-owner
export const reasoned = v.parse({}, job.payload);

// expect-clean: stored-cursor-owner/stored-cursor-owner
export const setting = job.payload?.["paused"];
