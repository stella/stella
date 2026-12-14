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
type State = { owner: Ownership; deletes: number };
const initial = (): State => ({ owner: "writing", deletes: 0 });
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
          s.owner = "published";
          break;
        case "abandon":
          s.owner = "orphaned";
          s.deletes++;
          break;
        case "sweep":
          s.owner = "retired";
          s.deletes++;
          break;
        case "uncertain":
        case "restart":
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
    expect(w.snapshots.files.deletes, "published-keys-survive").toEqual(
      w.state.deletes,
    );
  },
});
