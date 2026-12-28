import { TaggedError } from "better-result";
import { Database } from "bun:sqlite";

import { sha256Hex } from "@stll/sha256/bun";

import type {
  JobSummary,
  ReviewReason,
} from "../../src/features/matter-import/worker-contract";

/** The causes a person can act on. Any other failure carries no kind. */
const FAILURE_KINDS = ["package", "matters", "client", "account"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export class MigrationError extends TaggedError("MigrationError")<{
  message: string;
  kind?: FailureKind;
}> {}

const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const replayElapsed = (started: number | null, now: number) =>
  started !== null && now - started >= REPLAY_WINDOW_MS;

export const digest = sha256Hex;

type Progress = {
  id: string;
  state: "queued" | "running" | "paused" | "review" | "complete";
  total: number;
  completed: number;
  pending: number | null;
  started: number | null;
  partial: string | null;
  reason: string | null;
};

export const jobId = (owner: string, archive: Uint8Array) =>
  digest(JSON.stringify([owner, digest(archive)]));

type HistoryRow = Omit<JobSummary, "reason"> & {
  started: number | null;
  kind: string | null;
};

const reviewReasonOf = (
  { state, pending, started, kind }: HistoryRow,
  now: number,
): ReviewReason | null => {
  if (state !== "review") {
    return null;
  }
  if (replayElapsed(started, now)) {
    return "expired";
  }
  const known = FAILURE_KINDS.find((candidate) => candidate === kind);
  if (known && known !== "package") {
    return known;
  }
  return pending === null ? "service" : "uncertain";
};

const archiveOperations = (db: Database) => ({
  requestArchive(owner: string, id: string) {
    return (
      db
        .query(
          `INSERT INTO rollbacks(job,state)
        SELECT id,'queued' FROM jobs WHERE owner=? AND id=? AND state='complete'
        AND EXISTS(SELECT 1 FROM imported_matters WHERE job=jobs.id AND archived=0)
        ON CONFLICT(job) DO UPDATE SET state='queued' WHERE rollbacks.state='review'`,
        )
        .run(owner, id).changes > 0
    );
  },
  nextArchive(owner: string) {
    return db
      .query<{ job: string }, [string]>(
        `UPDATE rollbacks SET state='running'
        WHERE job=(SELECT job FROM rollbacks r JOIN jobs j ON j.id=r.job
        WHERE j.owner=? AND r.state='queued' ORDER BY r.rowid LIMIT 1) RETURNING job`,
      )
      .get(owner);
  },
  endArchive(id: string, state: "review" | "archived" | "queued") {
    db.query(
      "UPDATE rollbacks SET state=? WHERE job=? AND state='running'",
    ).run(state, id);
  },
  toArchive(owner: string, id: string) {
    return db
      .query<{ destination: string }, [string, string]>(
        `SELECT destination FROM imported_matters m
        JOIN jobs j ON m.job=j.id WHERE j.owner=? AND j.id=? AND j.state='complete'
        AND m.archived=0 ORDER BY m.rowid`,
      )
      .all(owner, id);
  },
  markArchived(id: string, destination: string) {
    db.query(
      "UPDATE imported_matters SET archived=1 WHERE job=? AND destination=?",
    ).run(id, destination);
  },
});

const reviewOperations = (db: Database) => {
  const clearKind = (id: string) => {
    db.query("DELETE FROM review_kinds WHERE job=?").run(id);
  };
  return {
    clearKind,
    history(owner: string, now = Date.now()): JobSummary[] {
      return db
        .query<HistoryRow, [string]>(
          `SELECT j.id,j.state,j.completed,j.total,j.pending,j.started,k.kind,s.submitted,r.state AS rollback,
        count(m.destination) AS created,coalesce(sum(m.archived),0) AS archived
        FROM jobs j LEFT JOIN imported_matters m ON m.job=j.id
        LEFT JOIN submissions s ON s.job=j.id LEFT JOIN rollbacks r ON r.job=j.id
        LEFT JOIN review_kinds k ON k.job=j.id WHERE j.owner=?
        GROUP BY j.id ORDER BY j.rowid DESC`,
        )
        .all(owner)
        .map((row) => {
          const { started: _started, kind: _kind, ...job } = row;
          return { ...job, reason: reviewReasonOf(row, now) };
        });
    },
    hold: db.transaction((id: string, reason: string, kind?: FailureKind) => {
      db.query(
        "UPDATE jobs SET state='review',reason=? WHERE id=? AND state!='complete'",
      ).run(reason, id);
      clearKind(id);
      if (kind) {
        db.query("INSERT INTO review_kinds VALUES (?,?)").run(id, kind);
      }
    }),
  };
};

export const openQueue = (path: string) => {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA busy_timeout=5000");
  // Overwrite a completed job's archive instead of leaving it in free pages.
  db.run("PRAGMA secure_delete=ON");
  db.run(`CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL,
    total INTEGER NOT NULL, completed INTEGER DEFAULT 0,
    pending INTEGER, started INTEGER, partial TEXT, reason TEXT
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS archives (
    job TEXT PRIMARY KEY, content BLOB NOT NULL, clients TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS receipts (
    job TEXT NOT NULL, position INTEGER NOT NULL, destination TEXT NOT NULL,
    PRIMARY KEY (job, position)
  )`);
  // Only successful creates witnessed by this worker can become rollback
  // targets. Reconciled IDs and receipts predating this ledger are excluded.
  db.run(`CREATE TABLE IF NOT EXISTS imported_matters (
    job TEXT NOT NULL, destination TEXT NOT NULL, archived INTEGER DEFAULT 0,
    PRIMARY KEY (job, destination)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS submissions (
    job TEXT PRIMARY KEY, submitted INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS rollbacks (
    job TEXT PRIMARY KEY, state TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS review_kinds (
    job TEXT PRIMARY KEY, kind TEXT NOT NULL
  )`);
  const reviews = reviewOperations(db);
  const status = (id: string) =>
    db
      .query<Progress, [string]>(
        "SELECT id,state,total,completed,pending,started,partial,reason FROM jobs WHERE id=?",
      )
      .get(id);
  const receipts = (id: string) =>
    db
      .query<{ position: number; destination: string }, [string]>(
        "SELECT position,destination FROM receipts WHERE job=? ORDER BY position",
      )
      .all(id);
  const finish = db.transaction(
    (id: string, position: number, destination: string) => {
      const changed = db
        .query(
          `UPDATE jobs SET completed=completed+1,
      pending=NULL,started=NULL,partial=NULL,reason=NULL,
      state=CASE WHEN completed+1=total THEN 'complete' ELSE state END
      WHERE id=? AND pending=? AND completed=?`,
        )
        .run(id, position, position);
      if (!changed.changes) {
        throw new MigrationError({ message: "Step is no longer pending" });
      }
      reviews.clearKind(id);
      db.query(
        "DELETE FROM archives WHERE job=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND state='complete')",
      ).run(id, id);
      db.query("INSERT INTO receipts VALUES (?,?,?)").run(
        id,
        position,
        destination,
      );
    },
  );
  const payload = (id: string) => {
    const data = db
      .query<{ archive: Uint8Array; clients: string }, [string]>(
        "SELECT content AS archive,clients FROM archives WHERE job=?",
      )
      .get(id);
    if (!data) {
      throw new MigrationError({ message: "Missing queued archive" });
    }
    return { id, ...data };
  };
  return {
    hasOtherOwner(owner: string) {
      return Boolean(
        db.query("SELECT 1 FROM jobs WHERE owner<>? LIMIT 1").get(owner),
      );
    },
    finishMatter: db.transaction(
      (id: string, position: number, destination: string) => {
        finish(id, position, destination);
        db.query(
          "INSERT INTO imported_matters(job,destination) VALUES (?,?)",
        ).run(id, destination);
      },
    ),
    ...archiveOperations(db),
    history: reviews.history,
    hold: reviews.hold,
    payload,
    close: () => db.close(),
    status,
    receipts,
    finish,
    submit: db.transaction(
      ({
        owner,
        archive,
        total,
        clients,
      }: {
        owner: string;
        archive: Uint8Array;
        total: number;
        clients: (string | null)[];
      }) => {
        const id = jobId(owner, archive);
        const inserted = db
          .query(
            `INSERT INTO jobs(id,owner,state,total)
        VALUES (?,?,'queued',?) ON CONFLICT(id) DO NOTHING`,
          )
          .run(id, owner, total);
        if (inserted.changes) {
          db.query("INSERT INTO submissions VALUES (?,?)").run(id, Date.now());
          db.query("INSERT INTO archives VALUES (?,?,?)").run(
            id,
            archive,
            JSON.stringify(clients),
          );
        }
        return id;
      },
    ),
    // Called only by the holder of the worker lock. An interrupted write
    // needs reconciliation even when the server supports short-lived replay.
    recover() {
      db.run("UPDATE rollbacks SET state='review' WHERE state='running'");
      db.run(`UPDATE jobs SET state=CASE WHEN pending IS NULL THEN 'queued' ELSE 'review' END
         WHERE state='running' OR (state='paused' AND pending IS NOT NULL)`);
    },
    next(owner: string) {
      const job = db
        .query<{ id: string }, [string]>(
          `UPDATE jobs SET state='running' WHERE rowid=(
          SELECT rowid FROM jobs WHERE owner=? AND state='queued' ORDER BY rowid LIMIT 1
        ) RETURNING id`,
        )
        .get(owner);
      if (!job) {
        return null;
      }
      return payload(job.id);
    },
    begin(id: string, position: number) {
      return (
        db
          .query(
            `UPDATE jobs SET pending=?,started=COALESCE(started,?) WHERE id=? AND completed=?
        AND state='running' AND (pending IS NULL OR pending=completed)`,
          )
          .run(position, Date.now(), id, position).changes > 0
      );
    },
    checkpoint(id: string, partial: string) {
      db.query(
        "UPDATE jobs SET partial=? WHERE id=? AND pending IS NOT NULL",
      ).run(partial, id);
    },
    pause(id: string) {
      db.query(
        "UPDATE jobs SET state='paused' WHERE id=? AND state IN ('queued','running')",
      ).run(id);
    },
    resume(id: string) {
      reviews.clearKind(id);
      db.query(
        `UPDATE jobs SET state='queued',reason=NULL WHERE id=?
        AND state IN ('paused','review') AND pending IS NULL`,
      ).run(id);
    },
    retry(id: string, position: number) {
      reviews.clearKind(id);
      db.query(
        `UPDATE jobs SET state='queued',reason=NULL
        WHERE id=? AND state IN ('review','paused') AND pending=?`,
      ).run(id, position);
    },
  };
};
export type Queue = ReturnType<typeof openQueue>;
