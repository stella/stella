import { expect, test } from "bun:test";

import { createMaintenanceWriterWindow } from "./online-maintenance-writer-window";
import type { OnlineMigrationConnection } from "./online-migration-connection";

// A session whose COMMIT is decided by `commit`, given a promise that settles
// once the watchdog has asked the observer to terminate the session.
const windowWithCommit = (
  commit: (terminationRequested: Promise<undefined>) => Promise<void>,
) => {
  const termination = Promise.withResolvers<undefined>();
  const connection: OnlineMigrationConnection = {
    execute: async (statement) => {
      if (statement === "COMMIT") {
        await commit(termination.promise);
      }
    },
    query: async (statement) => {
      if (statement.includes("pg_backend_pid")) {
        return [{ pid: 4242 }];
      }
      if (statement.includes("pg_try_advisory_xact_lock")) {
        return [{ granted: true }];
      }
      return [];
    },
    release: () => undefined,
  };
  const observer: OnlineMigrationConnection = {
    execute: async () => undefined,
    query: async (statement) => {
      if (statement.includes("pg_terminate_backend")) {
        termination.resolve(undefined);
      }
      return [{ pg_terminate_backend: true }];
    },
    release: () => undefined,
  };
  return createMaintenanceWriterWindow(connection, async () => observer);
};

test("a commit acknowledged as the watchdog fires defers and reports the commit", async () => {
  const window = windowWithCommit(async (terminationRequested) => {
    await terminationRequested;
  });

  expect(await window(async () => "receipt")).toEqual({
    type: "deferred",
    reason: "writer-window-expired",
    committed: true,
  });
});

test("a window that expires before its commit defers with nothing committed", async () => {
  const window = windowWithCommit(async (terminationRequested) => {
    await terminationRequested;
    throw new Error("terminating connection due to administrator command");
  });

  expect(await window(async () => "receipt")).toEqual({
    type: "deferred",
    reason: "writer-window-expired",
    committed: false,
  });
});

test("a commit inside the window returns the work's result", async () => {
  const window = windowWithCommit(async () => undefined);

  expect(await window(async () => "receipt")).toEqual({
    type: "read",
    value: "receipt",
  });
});
