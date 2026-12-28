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

/**
 * Policies under which someone a thread is only shared with to view writes,
 * and the column that must name them on every row they write.
 */
const VIEW_READER_WRITES: ReadonlyMap<
  string,
  { column: string; reason: string }
> = new Map([
  ...["insert", "update", "delete"].map(
    (command) =>
      [
        `comments.comments_thread_${command}`,
        {
          column: "author_id",
          reason:
            "whoever reads a thread comments on it for the people in it; a comment is no part of the conversation and never reaches the model",
        },
      ] as const,
  ),
  [
    "notifications.user_update",
    {
      column: "user_id",
      reason:
        "a person marks their own notification read, while they still read the chat it points at",
    },
  ],
]);

/** Every policy but those on the shares themselves that lets a row be written. */
const writePolicies = () =>
  Object.values(schemaExports)
    .filter(isPgTable)
    .filter((table) => table !== schema.chatThreadShares)
    .flatMap((table) =>
      getTableConfig(table)
        .policies.filter((policy) => policy.for !== "select")
        .map((policy) => ({
          name: `${getTableConfig(table).name}.${policy.name}`,
          clauses: [policy.using, policy.withCheck].filter(
            (clause) => clause !== undefined,
          ),
        })),
    );

/** Splits a condition at `operator` where no parenthesis is open. */
const splitCondition = (condition: string, operator: "AND" | "OR") => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const token of condition.matchAll(/[()]|\b(?:AND|OR)\b/gu)) {
    if (token[0] === "(") {
      depth += 1;
    } else if (token[0] === ")") {
      depth -= 1;
    } else if (depth === 0 && token[0] === operator) {
      parts.push(condition.slice(start, token.index));
      start = token.index + operator.length;
    }
  }
  return [...parts, condition.slice(start)].map((part) => part.trim());
};

/** The condition inside parentheses that hold all of it, or null. */
const unwrapped = (condition: string): string | null => {
  let depth = 0;
  for (const { 0: token, index } of condition.matchAll(/[()]/gu)) {
    depth += token === "(" ? 1 : -1;
    if (depth === 0) {
      return condition.startsWith("(") && index === condition.length - 1
        ? condition.slice(1, -1).trim()
        : null;
    }
  }
  return null;
};

/**
 * Whether the clause holds only for rows whose `column` names the request's
 * own user: the comparison is one of the conditions all of which must hold.
 */
const requiresOwnRow = (clause: string, column: string): boolean => {
  const condition = clause.trim();
  if (splitCondition(condition, "OR").length > 1) {
    return false;
  }
  const conditions = splitCondition(condition, "AND");
  if (conditions.length > 1) {
    return conditions.some((part) => requiresOwnRow(part, column));
  }
  const inner = unwrapped(condition);
  return inner === null
    ? new RegExp(
        [
          `^${escapeRegExp(column)}\\s*=\\s*\\(\\s*SELECT\\s+current_setting\\(\\s*`,
          escapeRegExp(`'${SETTING_USER_ID}'`),
          "\\s*,\\s*true\\s*\\)\\s*\\)$",
        ].join(""),
        "u",
      ).test(condition)
    : requiresOwnRow(inner, column);
};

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

  test("a write policy that admits a share admits only a cowork share, or its reader's own rows", () => {
    // Besides the owner, the one writer a chat write policy may admit to the
    // conversation is a co-worker: a `cowork` share covering the writer. This
    // matches the SQL pattern only: every share probe in a write clause must
    // carry a `cts.role = 'cowork'` comparison; it cannot prove the comparison
    // is required on every branch. thread-shares.postgres.test.ts asserts the
    // behavior: a view reader's message and queue inserts are refused.
    // VIEW_READER_WRITES names every other policy, exactly.
    const dialect = new PgDialect();
    const viewWriters = writePolicies()
      .filter(({ clauses }) =>
        clauses
          .map((clause) => dialect.sqlToQuery(clause).sql)
          .some(
            (clause) =>
              (clause.match(/\bFROM chat_thread_shares cts\b/gu) ?? [])
                .length !==
              (clause.match(/\bcts\.role = 'cowork'/gu) ?? []).length,
          ),
      )
      .map(({ name }) => name);

    expect(viewWriters.toSorted()).toEqual(
      [...VIEW_READER_WRITES.keys()].toSorted(),
    );
  });

  test("every clause a view reader writes under requires the row to be their own", () => {
    const dialect = new PgDialect();
    const unbound = writePolicies().flatMap(({ clauses, name }) => {
      const own = VIEW_READER_WRITES.get(name);
      return own === undefined
        ? []
        : clauses
            .map((clause) => dialect.sqlToQuery(clause).sql)
            .filter((clause) => !requiresOwnRow(clause, own.column))
            .map(() => name);
    });

    expect(unbound).toEqual([]);
  });

  test("the row is the reader's own only where every branch says so", () => {
    const own = `author_id =\n  (SELECT current_setting('${SETTING_USER_ID}', true))`;
    const reads = "(workspace_id IS NULL AND EXISTS (SELECT 1 FROM t))";
    for (const clause of [
      own,
      `(${own} AND ${reads})`,
      `(${reads} AND (${own} AND true))`,
    ]) {
      expect(requiresOwnRow(clause, "author_id")).toBe(true);
    }
    for (const clause of [
      reads,
      `(${own} OR ${reads})`,
      `${own} AND ${reads} OR true`,
      `(${reads} AND (${own} OR true))`,
      `(${reads} AND NOT (${own}))`,
      `EXISTS (SELECT 1 FROM t WHERE ${own})`,
      `(ct.${own} AND ${reads})`,
      `(${own.replace(SETTING_USER_ID, "app.organization_id")} AND ${reads})`,
    ]) {
      expect(requiresOwnRow(clause, "author_id")).toBe(false);
    }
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
