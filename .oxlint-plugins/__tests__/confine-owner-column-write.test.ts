import { describe, expect, test } from "bun:test";

import { OWNERSHIP } from "../../scripts/ownership.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

describe.serial("chat message content ownership", () => {
  const entry = OWNERSHIP.find(({ id }) => id === "chat-message-content-write");
  const lint = async (
    statements: readonly string[],
    sourcePath = "apps/api/src/handlers/chat/chat-message-persistence.ts",
  ) =>
    await lintSingleRule(
      "confine-owner",
      [
        'import { chatMessages as messages } from "@/api/db/schema";',
        ...statements,
        "",
      ].join("\n"),
      { ruleOptions: { entries: [entry] }, sourcePath, cwd: "scratch" },
    );

  test("rejects every change that names the content or may name it", async () => {
    expect(
      await lint([
        "tx.update(messages).set({ content });",
        "tx.update(messages).set({ role, ...{ content } });",
        "tx.update(messages).set(values);",
        "tx.update(messages).set({ role, ...rest() });",
        "tx.update(messages).set({ [column]: value });",
        "tx.insert(messages).values(row).onConflictDoUpdate({ target, set: { content } });",
        "tx.insert(messages).values(row).onConflictDoUpdate(options);",
        "tx.update(messages).set({ role, ...(changed && { content }) });",
        "tx.update(messages).set(changed ? { role } : { content });",
      ]),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("allows first inserts, other columns and the owner", async () => {
    expect(
      await lint([
        "tx.insert(messages).values({ id, content });",
        "tx.insert(messages).values(rows);",
        "tx.update(messages).set({ role, ...(kept && { memoryExtractionEligible: false }) });",
      ]),
    ).toEqual([]);
    expect(
      await lint(
        ["tx.update(messages).set({ content });"],
        "apps/api/src/lib/chat/stored-message-content.ts",
      ),
    ).toEqual([]);
  });
});

describe.serial("cell claim write ownership", () => {
  const entry = OWNERSHIP.find(({ id }) => id === "cell-claim-write");
  const writerPath = "apps/api/src/lib/entities/example.ts";
  const lint = async (statements: readonly string[], sourcePath = writerPath) =>
    await lintSingleRule(
      "confine-owner",
      [
        'import { fields as cells } from "@/api/db/schema";',
        ...statements,
        "",
      ].join("\n"),
      { ruleOptions: { entries: [entry] }, sourcePath, cwd: "scratch" },
    );

  test("names the four claim columns and the two owners", () => {
    expect(entry?.enforcement).toMatchObject({
      kind: "table-column-write",
      table: "fields",
      columns: ["ownerRunId", "ownerBatchId", "deadlineAt", "attempt"],
    });
    expect(entry?.owner).toEqual([
      "apps/api/src/lib/workflow-queue.ts",
      "apps/api/src/lib/workflow/orphan-cells.ts",
    ]);
  });

  test("rejects claim writes in updates, inserts, conflict sets and resolvable payloads", async () => {
    expect(
      await lint([
        "db.update(cells).set({ ownerRunId: null });",
        "db.insert(cells).values({ content, attempt: 0 });",
        "db.insert(cells).values([{ content }, { content, deadlineAt }]);",
        "db.insert(cells).values({ content }).onConflictDoUpdate({ target, set: { ownerBatchId: null } });",
        "const claim = { ownerRunId: run, attempt: 0 }; db.update(cells).set({ ...claim });",
        'db.update(cells).set({ ["ownerRunId"]: null });',
        "const update = db.update(cells); update.set({ ownerRunId: null });",
        "const conflict = { target, set: { attempt: 1 } }; db.insert(cells).values({ content }).onConflictDoUpdate(conflict);",
        "db.insert(cells).values({ content }).onConflictDoUpdate({ target, [`set`]: { deadlineAt } });",
        "const rows = [{ content, ownerBatchId }]; db.insert(cells).values([...rows]);",
      ]),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test("allows other columns, other tables, and the owners", async () => {
    expect(
      await lint([
        "db.update(cells).set({ content, aiSettlement: null });",
        "db.insert(cells).values({ ...carriedFieldValues(field), id });",
        'import { schedulerJobs } from "@/api/db/schema"; db.update(schedulerJobs).set({ attempt: 1 });',
      ]),
    ).toEqual([]);
    expect(
      await lint(
        ["db.update(cells).set({ ownerRunId: null });"],
        "apps/api/src/lib/workflow/orphan-cells.ts",
      ),
    ).toEqual([]);
  });
});
