import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// A copied chat records who wrote each message and attached each file. No
// answer and no tool gives that away, so whoever reads the two columns, or a
// whole row that holds them, is named here with what keeps them in.
const READERS = {
  "handlers/chat/messages/revisions/read-message.ts":
    "Projects the message; its type check refuses the two columns.",
  "handlers/chat/messages/revisions/revision-on-tx.ts":
    "Locks the message and answers with a revision number.",
  "lib/account-export/pages.ts":
    "The person's own data file; its projections excuse the two columns.",
  "lib/chat/own-chat-content.ts":
    "Builds the two columns for the update that stores an edit; selects neither.",
} as const satisfies Record<string, string>;

const TABLE = String.raw`(?:chatMessages|userFiles)`;

const READS_AUTHOR = [
  // The columns themselves.
  new RegExp(String.raw`\b${TABLE}\s*\.\s*(?:origin|authorUserId)\b`, "u"),
  // A whole row: `select().from(table)`, `select({ row: table })`, a spread
  // of its columns, a RETURNING without a list.
  new RegExp(String.raw`\.select\(\)\s*\.from\(\s*${TABLE}\b`, "u"),
  new RegExp(String.raw`\b\w+:\s*${TABLE}\s*[,}]`, "u"),
  new RegExp(String.raw`get(?:Table)?Columns\(\s*${TABLE}\b`, "u"),
  new RegExp(
    String.raw`\.(?:insert|update|delete)\(\s*${TABLE}\s*\)[^;]*?\.returning\(\s*\)`,
    "u",
  ),
];

/** The arguments of each relational read of the two tables. */
const relationalReads = (source: string) =>
  [
    ...source.matchAll(
      /\bquery\s*\.\s*(?:chatMessages|userFiles)\s*\.\s*find(?:Many|First)\(/gu,
    ),
  ].map((match) => {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    while (depth > 0 && end < source.length) {
      depth += { "(": 1, ")": -1 }[source[end] ?? ""] ?? 0;
      end += 1;
    }
    return source.slice(start, end);
  });

/** Whether a relational read takes more than a plain list of other columns. */
const takesAuthorColumns = (read: string): boolean => {
  // Its own options only: a joined table's `columns` stand deeper.
  let depth = 0;
  let own = "";
  for (const char of read) {
    depth += { "{": 1, "}": -1 }[char] ?? 0;
    own += depth <= 2 ? char : "";
  }
  const columns = /\bcolumns\s*:\s*\{([^{}]*)\}/u.exec(own)?.at(1);
  return (
    columns === undefined ||
    /\b(?:origin|authorUserId)\b|\.\.\./u.test(columns) ||
    // A list of exclusions takes every column it does not name.
    !/:\s*true\b/u.test(columns)
  );
};

const readsAuthor = (source: string): boolean =>
  READS_AUTHOR.some((pattern) => pattern.test(source)) ||
  relationalReads(source).some(takesAuthorColumns) ||
  // Raw SQL over the two tables.
  (/\b(?:chat_messages|user_files)\b/u.test(source) &&
    /\bauthor_user_id\b/u.test(source));

test("only the named readers see who wrote a copied message or file", () => {
  const root = path.resolve(import.meta.dir, "../..");
  const readers = [...new Bun.Glob("**/*.ts").scanSync(root)]
    .filter(
      (file) =>
        !file.endsWith(".test.ts") &&
        !file.startsWith("tests/") &&
        !file.startsWith("db/"),
    )
    .filter((file) => readsAuthor(readFileSync(path.join(root, file), "utf-8")))
    .toSorted();
  expect(readers).toEqual(Object.keys(READERS).toSorted());
});

test.each([
  "tx.select({ who: chatMessages.authorUserId }).from(chatMessages)",
  "tx.select().from(userFiles)",
  "tx.select({ message: chatMessages }).from(chatMessages)",
  "tx.select({ ...getColumns(chatMessages) }).from(chatMessages)",
  "tx.update(userFiles).set({ fileName }).where(own()).returning()",
  "tx.query.chatMessages.findMany({ where: { id: { eq: id } }, limit: 1 })",
  "tx.query.chatMessages.findMany({ columns: { id: true, authorUserId: true } })",
  "tx.query.userFiles.findFirst({ columns: { s3Key: false } })",
  "tx.query.userFiles.findFirst({ columns: { ...FILE_COLUMNS, id: true } })",
  "tx.query.userFiles.findMany({ with: { thread: { columns: { id: true } } } })",
  "sql`SELECT m.author_user_id FROM chat_messages m`",
])("the census sees %s", (source) => {
  expect(readsAuthor(source)).toBe(true);
});

test.each([
  "tx.select({ id: chatMessages.id }).from(chatMessages)",
  "tx.query.userFiles.findMany({ where: { id: { in: ids() } }, columns: { id: true } })",
  "tx.update(userFiles).set({ fileName }).returning({ id: userFiles.id })",
])("the census passes %s", (source) => {
  expect(readsAuthor(source)).toBe(false);
});
