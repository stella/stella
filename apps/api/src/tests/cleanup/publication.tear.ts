import "@/api/tests/setup-env";
import { choice, expect, host, test } from "@anomaly/tear/mbt";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { bufferObjectCleanupIntents } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  executeRowsDatabase,
  executeRowsSafeDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { getRlsFixture } from "@/api/tests/security/rls-fixture";

import {
  openPublication,
  type Operation,
  operations,
  type Ownership,
} from "./publication";

let fixture: ReturnType<typeof getRlsFixture> | undefined;
const open = async () => {
  fixture ??= getRlsFixture();
  const { testDb, ids } = await fixture;
  await testDb.delete(bufferObjectCleanupIntents);
  const db = executeRowsDatabase(testDb);
  const run = await openPublication(
    executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1)),
    { workspaceId: ids.wsA1, organizationId: ids.orgA },
    safeDbFromScoped(async (work) => await db.transaction(work)),
  );
  return { run, last: initial() };
};
type Action = { op: Operation };
type State = {
  owner: Ownership;
  deletes: number;
  originalPresent: boolean;
  replacementPresent: boolean;
};
const initial = (): State => ({
  owner: "writing",
  deletes: 0,
  originalPresent: false,
  replacementPresent: false,
});
const files = host<Awaited<ReturnType<typeof open>>, Action, Action, State>({
  open,
  async act(app, action) {
    app.last = await app.run(action.op);
    return action;
  },
  observe: (app) => app.last,
});
export default test<Action, State, { files: typeof files }>({
  id: "file-publication-recovery",
  hosts: { files },
  maxSteps: 8,
  state: initial,
  choices: ({ state }) =>
    operations
      .filter((op) => {
        if (op === "late") {
          return state.owner === "recovering" && !state.originalPresent;
        }
        if (op === "publish") {
          return state.owner === "writing";
        }
        if (op === "restart" || op === "sweep") {
          return state.owner === "recovering" || state.owner === "orphaned";
        }
        return state.owner !== "orphaned";
      })
      .map((op) => choice({ op })),
  act(w, action) {
    const s = w.state;
    if (s.owner !== "published" && s.owner !== "retired") {
      const { op } = action;
      switch (op) {
        case "publish":
          s.originalPresent = true;
          s.owner = "published";
          break;
        case "abandon":
          s.originalPresent = true;
          s.owner = "orphaned";
          s.deletes++;
          break;
        case "late":
          s.originalPresent = true;
          s.replacementPresent = true;
          break;
        case "sweep":
          s.originalPresent = false;
          s.owner = "retired";
          s.deletes++;
          break;
        case "uncertain":
        case "restart":
          s.originalPresent = false;
          s.owner = "recovering";
          s.deletes += op === "restart" ? 2 : 1;
          break;
      }
    }
    w.hosts.files.send(action);
  },
  check(w) {
    expect(w.snapshots.files.owner, "durable-cleanup-owner").toEqual(
      w.state.owner,
    );
    expect(
      w.snapshots.files.originalPresent,
      "original-object-lifetime",
    ).toEqual(w.state.originalPresent);
    expect(
      w.snapshots.files.replacementPresent,
      "published-replacement-survives",
    ).toEqual(w.state.replacementPresent);
    expect(w.snapshots.files.deletes, "exact-delete-count").toEqual(
      w.state.deletes,
    );
  },
});
