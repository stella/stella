import { Glob } from "bun";
import { expect, test } from "bun:test";
import path from "node:path";

// A comment is for people. Only the modules below name the tables that hold
// comments and mentions, so nothing that writes a prompt, a title, a summary,
// a search row or a tool result can read one unnoticed: a new reader fails
// here and has to say what it does with them.

const SRC = path.join(import.meta.dir, "../../..");

const READERS = [
  // What a member sees, writes, edits and deletes.
  "handlers/chat/comments/add.ts",
  "handlers/chat/comments/delete.ts",
  "handlers/chat/comments/list.ts",
  "handlers/chat/comments/places.ts",
  "handlers/chat/comments/shared.ts",
  "handlers/chat/comments/update.ts",
  "handlers/tasks/comments/create.ts",
  "handlers/tasks/comments/delete.ts",
  "handlers/tasks/comments/list.ts",
  "handlers/tasks/comments/update.ts",
  "lib/entities/comments/mentions.ts",
  "lib/entities/comments/read.ts",
  // Who is told of them.
  "lib/chat/comment-notifications.ts",
  "lib/entities/comments/audience.ts",
  "lib/entities/comments/mention-work.ts",
];

/** An import of either table from the schema, however the list is laid out. */
const NAMES_COMMENT_TABLES =
  /import\s*\{[^}]*\b(?:comments|commentMentions)\b[^}]*\}\s*from\s*"@\/api\/db\/schema(?:\/comments)?"/u;

test("only the comment modules read people's comments", async () => {
  const readers: string[] = [];
  for await (const file of new Glob("{handlers,lib,mcp,http}/**/*.ts").scan(
    SRC,
  )) {
    if (/\.test(?:-support)?\.ts$/u.test(file)) {
      continue;
    }
    if (
      NAMES_COMMENT_TABLES.test(await Bun.file(path.join(SRC, file)).text())
    ) {
      readers.push(file);
    }
  }
  expect(readers.toSorted()).toEqual(READERS.toSorted());
});
