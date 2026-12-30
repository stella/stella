import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { chatPlaceholderOrigins, mcpUserConnections } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  anonymized,
  done,
  READ,
  registerConnectorCalls,
  RETURNED,
  TYPED,
  WRITE,
} from "@/api/tests/helpers/connector-calls-chat";
import type { Connection } from "@/api/tests/helpers/connector-calls-chat";

const { createThread, database, seedConnection } = registerConnectorCalls(
  import.meta.path,
);

/** A chat whose first turn read `RETURNED` from the connection. */
const threadWithReturnedValue = async (connection: Connection) => {
  const { allow, call, harness, threadId } = createThread(connection, () => ({
    person: RETURNED,
  }));
  const page = await harness.openWebClient(threadId);
  const read = call(READ, { query: "register" });
  harness.script(threadId, [read]);
  await page.sendUserMessage(Bun.randomUUIDv7(), "Who is it?", anonymized);
  await allow(page, read, done);
  page.dispose();
  await harness.close();
  return threadId;
};

/** What a later turn of the chat sends to `connection` for that value. */
const sentInLaterTurn = async (
  threadId: SafeId<"chatThread">,
  connection: Connection,
) => {
  const { allow, call, harness, received } = createThread(
    connection,
    () => ({}),
    threadId,
  );
  const page = await harness.openWebClient(threadId);
  const again = call(READ, { query: "[PERSON_2]" });
  harness.script(threadId, [again]);
  await page.sendUserMessage(Bun.randomUUIDv7(), "Look again", anonymized);
  await allow(page, again, done);
  page.dispose();
  await harness.close();
  return received;
};

describe("a value a connected service returned", () => {
  test("goes back to it as a whole argument, in its own spelling; a typed name does not", async () => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      () => ({
        person: RETURNED.toUpperCase(),
        note: `Seen by ${RETURNED}.`,
        id: 7,
      }),
    );
    const page = await harness.openWebClient(threadId);
    const first = call(READ, { query: "[PERSON_2]" });
    const second = call(READ, {
      count: 7,
      note: "About [PERSON_3]",
      parties: [{ name: "[PERSON_3]" }, { name: " [PERSON_3]" }],
      query: "[PERSON_3]",
    });
    harness.script(threadId, [first]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Look up ${TYPED}`,
      anonymized,
    );
    await allow(page, first, second);
    await allow(page, second, done);

    expect(received).toEqual([
      { query: "[PERSON_2]" },
      {
        count: 7,
        note: "About [PERSON_3]",
        parties: [{ name: RETURNED.toUpperCase() }, { name: " [PERSON_3]" }],
        query: RETURNED.toUpperCase(),
      },
    ]);
    page.dispose();
    await harness.close();
  });

  test("goes back in a later turn, and not once its connection is removed", async () => {
    const connection = await seedConnection();
    const threadId = await threadWithReturnedValue(connection);

    const stored = await database()
      .select()
      .from(chatPlaceholderOrigins)
      .where(eq(chatPlaceholderOrigins.threadId, threadId));
    expect(stored.map(({ value }) => value)).toEqual([RETURNED]);
    expect(JSON.stringify(stored)).not.toContain("secret-token");

    expect(await sentInLaterTurn(threadId, connection)).toEqual([
      { query: RETURNED },
    ]);

    await database()
      .delete(mcpUserConnections)
      .where(eq(mcpUserConnections.id, connection.userConnectionId));
    expect(
      await database().$count(
        chatPlaceholderOrigins,
        and(
          eq(chatPlaceholderOrigins.threadId, threadId),
          eq(chatPlaceholderOrigins.connectionId, connection.userConnectionId),
        ),
      ),
    ).toBe(0);
  });

  test.each<[string, (connection: Connection) => Promise<Connection>]>([
    ["account", async (connection) => ({ ...connection, account: "2" })],
    [
      "address",
      async (connection) => ({
        ...connection,
        url: "https://other.example.test/mcp",
      }),
    ],
    ["connection", async () => await seedConnection()],
  ])("goes to no other %s in a later turn", async (_other, otherThan) => {
    const connection = await seedConnection();
    const threadId = await threadWithReturnedValue(connection);
    expect(
      await sentInLaterTurn(threadId, await otherThan(connection)),
    ).toEqual([{ query: "[PERSON_2]" }]);
  });
});

test("a result reaches the model under its names where the connection is removed while the call runs", async () => {
  const connection = await seedConnection();
  const { allow, call, harness, received, threadId } = createThread(
    connection,
    async () => {
      await database()
        .delete(mcpUserConnections)
        .where(eq(mcpUserConnections.id, connection.userConnectionId));
      return { person: RETURNED };
    },
  );
  const page = await harness.openWebClient(threadId);
  const write = call(WRITE, { query: "register" });
  harness.script(threadId, [write]);
  await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", anonymized);
  await allow(page, write, done);

  expect(received).toEqual([{ query: "register" }]);
  const sent = (harness.promptsOf(threadId).at(-1) ?? []).join("\n");
  expect(sent).toContain("[PERSON_2]");
  expect(sent).not.toContain(RETURNED);
  expect(sent).not.toContain("Failed to anonymize");
  const answer = await harness.lastAssistant(threadId);
  expect(answer.metadata?.turnOutcome).toEqual({ type: "completed" });
  expect(
    answer.parts.find(
      (part) => part.type === "tool-call" && part.id === write.toolCallId,
    ),
  ).toMatchObject({ state: "complete" });
  expect(
    await database().$count(
      chatPlaceholderOrigins,
      eq(chatPlaceholderOrigins.threadId, threadId),
    ),
  ).toBe(0);
  page.dispose();
  await harness.close();
});

describe("a text that is no value of a connected service", () => {
  test("a text written like a placeholder is none, also one the chat has", async () => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      () => ({ id: "[ITEM_1]", owner: "[PERSON_2]", person: RETURNED }),
    );
    const page = await harness.openWebClient(threadId);
    const first = call(READ, { query: "register" });
    const second = call(READ, { note: "[PERSON_2]", query: "[PERSON_3]" });
    harness.script(threadId, [first]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Look up ${TYPED}`,
      anonymized,
    );
    await allow(page, first, second);
    const stored = await database()
      .select({
        label: chatPlaceholderOrigins.label,
        value: chatPlaceholderOrigins.value,
      })
      .from(chatPlaceholderOrigins)
      .where(eq(chatPlaceholderOrigins.threadId, threadId));
    expect(stored).toEqual([{ label: "PERSON", value: RETURNED }]);
    await allow(page, second, done);

    expect(received).toEqual([
      { query: "register" },
      { note: "[PERSON_2]", query: RETURNED },
    ]);
    page.dispose();
    await harness.close();
  });

  test.each([
    [
      "the message of a failed call",
      () => {
        throw new ChatToolError({
          kind: "invalid-input",
          message: `Nobody is called ${RETURNED}`,
        });
      },
    ],
    ["a placeholder it was sent", (input: unknown) => input],
  ])("%s gives it nothing back", async (_name, answer) => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      answer,
    );
    const page = await harness.openWebClient(threadId);
    const first = call(READ, { query: "[PERSON_2]" });
    const second = call(READ, { note: "[PERSON_3]", query: "[PERSON_2]" });
    harness.script(threadId, [first]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Look up ${TYPED}`,
      anonymized,
    );
    await allow(page, first, second);
    await allow(page, second, done);

    expect(received).toEqual([
      { query: "[PERSON_2]" },
      { note: "[PERSON_3]", query: "[PERSON_2]" },
    ]);
    expect(
      await database().$count(
        chatPlaceholderOrigins,
        eq(chatPlaceholderOrigins.threadId, threadId),
      ),
    ).toBe(0);
    page.dispose();
    await harness.close();
  });

  test("a result keeps no more of its values than the limit", async () => {
    const people = Array.from(
      { length: LIMITS.chatPlaceholderOriginsPerResultMax + 1 },
      (_, index) => `Osoba ${index}`,
    );
    const { allow, call, harness, threadId } = createThread(
      await seedConnection(),
      () => ({ people }),
    );
    const page = await harness.openWebClient(threadId);
    const read = call(READ, { query: "register" });
    harness.script(threadId, [read]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Who is there?", anonymized);
    await allow(page, read, done);

    expect(
      await database().$count(
        chatPlaceholderOrigins,
        eq(chatPlaceholderOrigins.threadId, threadId),
      ),
    ).toBe(LIMITS.chatPlaceholderOriginsPerResultMax);
    page.dispose();
    await harness.close();
  });
});
