import { Glob } from "bun";
import { expect, test } from "bun:test";
import * as v from "valibot";

import listThreadComments from "@/api/handlers/chat/comments/list";

// A comment is part of what the chat shows: whoever may not open chats may
// neither read nor write one, whichever route in this folder they ask.

const endpointSchema = v.object({
  default: v.object({
    config: v.object({
      permissions: v.record(v.string(), v.array(v.string())),
    }),
    handler: v.function(),
  }),
});

test("every route for a chat's comments asks for what opening the chat asks for", async () => {
  const needed: readonly string[] = listThreadComments.config.permissions.chat;
  const routes: string[] = [];
  const open: string[] = [];
  for await (const file of new Glob("*.ts").scan(import.meta.dir)) {
    if (file.endsWith(".test.ts")) {
      continue;
    }
    const module: unknown = await import(`./${file}`);
    if (!v.is(v.object({ default: v.unknown() }), module)) {
      continue;
    }
    routes.push(file);
    // A default export without a config or permissions fails the parse.
    const { permissions } = v.parse(endpointSchema, module).default.config;
    if (!needed.every((action) => permissions["chat"]?.includes(action))) {
      open.push(file);
    }
  }
  expect(needed).not.toEqual([]);
  expect(open).toEqual([]);
  expect(routes).toContain("list.ts");
  expect(routes.length).toBeGreaterThanOrEqual(6);
});
