import { TaggedError } from "better-result";
import { Database } from "bun:sqlite";

import { sha256Hex } from "@stll/sha256/bun";

export class MigrationError extends TaggedError("MigrationError")<{
  message: string;
}> {}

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

export const openQueue = (path: string) => {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA busy_timeout=5000");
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
      db.run(`UPDATE jobs SET state=CASE WHEN pending IS NULL THEN 'queued' ELSE 'review' END
         WHERE state='running'`);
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
    hold(id: string, reason: string) {
      db.query(
        "UPDATE jobs SET state='review',reason=? WHERE id=? AND state!='complete'",
      ).run(reason, id);
    },
    pause(id: string) {
      db.query(
        "UPDATE jobs SET state='paused' WHERE id=? AND state IN ('queued','running')",
      ).run(id);
    },
    resume(id: string) {
      db.query(
        `UPDATE jobs SET state='queued',reason=NULL WHERE id=?
        AND state IN ('paused','review') AND pending IS NULL`,
      ).run(id);
    },
    retry(id: string, position: number) {
      db.query(
        `UPDATE jobs SET state='queued',reason=NULL
        WHERE id=? AND state IN ('review','paused') AND pending=?`,
      ).run(id, position);
    },
  };
};
export type Queue = ReturnType<typeof openQueue>;
