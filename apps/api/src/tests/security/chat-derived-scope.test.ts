import { describe, expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";

import { escapeRegExp } from "@stll/text-normalize";

import { SETTING_USER_ID } from "@/api/db/rls";
import * as schema from "@/api/db/schema";

/**
 * Rows that reference a chat thread restate what the thread put in front of
 * the model, so each must be held to the thread's data scope: either its RLS
 * joins `chat_threads` (and so applies the thread's own scope check), or it
 * carries its own `source_data_workspace_ids` enforced by its policies.
 * A new table referencing `chat_threads` has to take one of those shapes.
 */

const SOURCE_SCOPE_COLUMN = "source_data_workspace_ids";

/**
 * Tables that reference a thread but hold no content derived from it: they
 * point a file, template or stored tool approval at a thread, and following
 * the pointer reads the thread under the thread's own scope.
 */
const POINTER_ONLY_TABLES: ReadonlyMap<string, string> = new Map([
  [
    "ai_execution_records",
    "names the chat whose stored result an AI action produced and where that ran; metadata only (computer, harness, run or the cloud's reason), never a prompt, answer or thread content",
  ],
  ["file_chat_threads", "maps a file to its latest thread id"],
  ["template_chat_threads", "maps a template to its latest thread id"],
  [
    "chat_tool_grants",
    "names the conversation a tool approval applies in; holds a tool name, never thread content",
  ],
  [
    "chat_thread_reader_states",
    "holds a reader's own read marker and pin of a thread shared with them; ids and timestamps, never thread content, and every read of it joins the thread under the thread's own read policy",
  ],
  [
    "chat_thread_shares",
    "names who besides the owner may read a thread, and with which role; holds ids only, and the thread's own read policy applies every reader's matter and data scope",
  ],
  [
    "chat_limit_reminders",
    "names the conversation a usage-limit reminder is for; holds a turn id and a time, never thread content",
  ],
  [
    "desktop_runner_runs",
    "names the thread whose turn started a run on the member's computer; owner-only RLS denies every application role, and only the thread's own member reads the run back, by account and organization",
  ],
  [
    "desktop_runner_folder_restores",
    "names the thread whose folder a member asked to undo, with its state; holds no thread content, owner-only RLS denies every application role, and the undo routes read the turn through the member's chat scope first",
  ],
]);

const renderPolicies = (table: PgTable): string => {
  const dialect = new PgDialect();
  return getTableConfig(table)
    .policies.flatMap((policy) => [policy.using, policy.withCheck])
    .filter((clause) => clause !== undefined)
    .map((clause) => dialect.sqlToQuery(clause).sql)
    .join("\n");
};

const isPgTable = (value: unknown): value is PgTable => is(value, PgTable);

// Annotated as `unknown` so the traversal does not infer a union of every
// table type.
const schemaExports: Record<string, unknown> = { ...schema };

const tablesReferencingChatThreads = (): PgTable[] =>
  Object.values(schemaExports)
    .filter(isPgTable)
    .filter(
      (table) =>
        table !== schema.chatThreads &&
        getTableConfig(table).foreignKeys.some(
          (foreignKey) =>
            foreignKey.reference().foreignTable === schema.chatThreads,
        ),
    );

describe("chat-derived rows carry the thread's data scope", () => {
  test("the schema has tables referencing chat threads", () => {
    expect(tablesReferencingChatThreads().length).toBeGreaterThan(0);
  });

  test("each is scoped by a thread join or its own source scope", () => {
    const carriesThreadScope = (
      table: PgTable,
      visited: Set<PgTable>,
    ): boolean => {
      if (visited.has(table)) {
        return false;
      }
      visited.add(table);
      const config = getTableConfig(table);
      const policies = renderPolicies(table);
      if (/\bchat_threads\b/u.test(policies)) {
        return true;
      }
      if (
        config.columns.some((column) => column.name === SOURCE_SCOPE_COLUMN) &&
        policies.includes(SOURCE_SCOPE_COLUMN)
      ) {
        return true;
      }
      // A policy may inherit scope through an RLS-protected parent row;
      // derive that parent from the schema rather than exempting its child.
      return config.foreignKeys.some((foreignKey) => {
        const parent = foreignKey.reference().foreignTable;
        const parentConfig = getTableConfig(parent);
        return (
          parentConfig.enableRLS &&
          new RegExp(String.raw`\b${parentConfig.name}\b`, "u").test(
            policies,
          ) &&
          carriesThreadScope(parent, new Set(visited))
        );
      });
    };
    const unscoped = tablesReferencingChatThreads()
      .filter(
        (table) =>
          !POINTER_ONLY_TABLES.has(getTableConfig(table).name) &&
          !carriesThreadScope(table, new Set()),
      )
      .map((table) => getTableConfig(table).name);

    expect(unscoped).toEqual([]);
  });

  test("a write policy that reads chat threads names a thread owner comparison", () => {
    // A thread is readable through its shares, so a join to `chat_threads`
    // proves visibility, not ownership: every write check that relies on the
    // join must also name the owner. This scans the policy SQL for a
    // `ct.user_id =` comparison anywhere in the clause; it cannot prove the
    // comparison binds the joined row. thread-shares.postgres.test.ts asserts
    // the behavior: a participant's thread update, message insert and delete,
    // and revision insert leave the stored rows unchanged.
    const dialect = new PgDialect();
    const unbound = Object.values(schemaExports)
      .filter(isPgTable)
      .filter((table) => table !== schema.chatThreads)
      .flatMap((table) =>
        getTableConfig(table)
          .policies.filter((policy) => policy.for !== "select")
          .flatMap((policy) =>
            [policy.using, policy.withCheck]
              .filter((clause) => clause !== undefined)
              .map((clause) => dialect.sqlToQuery(clause).sql)
              .filter(
                (clause) =>
                  /\bchat_threads\b/u.test(clause) &&
                  !/\bct\.user_id\s*=/u.test(clause),
              )
              .map(() => `${getTableConfig(table).name}.${policy.name}`),
          ),
      );

    expect(unbound).toEqual([]);
  });

  test("a write policy that admits a share admits only a cowork share", () => {
    // Besides the owner, the one writer a chat write policy may admit is a
    // co-worker: a `cowork` share covering the writer. This matches the SQL
    // pattern only: every share probe in a write clause must carry a
    // `cts.role = 'cowork'` comparison; it cannot prove the comparison is
    // required on every branch. thread-shares.postgres.test.ts asserts the
    // behavior: a view reader's message and queue inserts are refused.
    const dialect = new PgDialect();
    const viewWriters = Object.values(schemaExports)
      .filter(isPgTable)
      .filter((table) => table !== schema.chatThreadShares)
      .flatMap((table) =>
        getTableConfig(table)
          .policies.filter((policy) => policy.for !== "select")
          .flatMap((policy) =>
            [policy.using, policy.withCheck]
              .filter((clause) => clause !== undefined)
              .map((clause) => dialect.sqlToQuery(clause).sql)
              .filter(
                (clause) =>
                  (clause.match(/\bFROM chat_thread_shares cts\b/gu) ?? [])
                    .length !==
                  (clause.match(/\bcts\.role = 'cowork'/gu) ?? []).length,
              )
              .map(() => `${getTableConfig(table).name}.${policy.name}`),
          ),
      );

    expect(viewWriters).toEqual([]);
  });

  test("owner-only chat tables admit no share in their write policies", () => {
    // What only the owner writes, whoever co-works in the thread: the thread's
    // existence (insert and delete; its updates are guarded column by column
    // in the database), what the owner's search indexes, and every person's
    // own state. Revisions are their writer's own (the test below).
    const OWNER_ONLY_WRITES = new Map<PgTable, string>([
      [schema.chatThreads, "creating and deleting a thread is its owner's"],
      [schema.chatSecrets, "a secret is one person's, in one thread"],
      [
        schema.chatThreadSearchDocuments,
        "the owner's search over their own threads, written by the root connection",
      ],
      [
        schema.chatMessageSearchDocuments,
        "the owner's search over their own threads, written by the root connection",
      ],
      [schema.chatToolGrants, "a person's own tool approvals"],
      [schema.chatLimitReminders, "a person's own reminder"],
      [schema.chatThreadReaderStates, "a reader's own read marker and pin"],
    ]);
    const dialect = new PgDialect();
    const admitted = [...OWNER_ONLY_WRITES.keys()].flatMap((table) =>
      getTableConfig(table)
        .policies.filter(
          (policy) =>
            policy.for !== "select" &&
            !(table === schema.chatThreads && policy.for === "update"),
        )
        .filter((policy) =>
          [policy.using, policy.withCheck]
            .filter((clause) => clause !== undefined)
            .some((clause) =>
              /\bchat_thread_shares\b/u.test(dialect.sqlToQuery(clause).sql),
            ),
        )
        .map((policy) => `${getTableConfig(table).name}.${policy.name}`),
    );

    expect(admitted).toEqual([]);
  });

  test("a revision is written only under its writer's own name", () => {
    // A co-worker edits the answers of the turns they sent in a shared
    // thread, so the revision policies admit shares; each write still binds
    // the revision's recorded writer to the request's own user.
    const writerBinding = new RegExp(
      [
        "chat_message_revisions\\.created_by\\s*=\\s*\\(\\s*SELECT\\s+current_setting\\(\\s*",
        escapeRegExp(`'${SETTING_USER_ID}'`),
        "\\s*,\\s*true\\s*\\)\\s*\\)",
      ].join(""),
      "u",
    );
    const dialect = new PgDialect();
    const writes = getTableConfig(schema.chatMessageRevisions).policies.filter(
      (policy) => policy.for !== "select",
    );
    const unbound = writes.flatMap((policy) =>
      [policy.withCheck, policy.using]
        .filter((clause) => clause !== undefined)
        .filter((clause) => !writerBinding.test(dialect.sqlToQuery(clause).sql))
        .map(() => policy.name),
    );

    expect(writes.map((policy) => policy.name)).not.toEqual([]);
    expect(writes.filter((policy) => policy.withCheck === undefined)).toEqual(
      [],
    );
    expect(unbound).toEqual([]);
  });

  test("pointer-only exemptions name tables that still reference threads", () => {
    const referencing = new Set(
      tablesReferencingChatThreads().map((table) => getTableConfig(table).name),
    );

    expect(
      [...POINTER_ONLY_TABLES.keys()].filter((name) => !referencing.has(name)),
    ).toEqual([]);
  });
});
