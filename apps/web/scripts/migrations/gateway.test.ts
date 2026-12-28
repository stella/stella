import { expect, test } from "bun:test";
import * as v from "valibot";

import { MAX_PACKAGE_BYTES } from "../../src/features/matter-import/migration-package";
import {
  historySchema,
  MIGRATION_PATH,
} from "../../src/features/matter-import/worker-contract";
import { gateway, processArchives } from "./gateway";
import { MigrationError, openQueue, type Queue } from "./queue";

const owner = "import-owner";
const origin = "https://app.example.test";
const organizationId = "org";
const code = Bun.randomUUIDv7();

const setup = (queue: Queue) => {
  const fetch = gateway({
    origin,
    organizationId,
    code,
    queue,
    owner,
    enqueue: async (archive) => {
      queue.submit({ owner, archive, total: 3, clients: [null, null] });
    },
  });
  return async (input: unknown, organization = organizationId) => {
    const upload = input instanceof Uint8Array;
    const body = upload
      ? Uint8Array.from(input)
      : new TextEncoder().encode(JSON.stringify(input));
    return await fetch(
      new Request(new URL(MIGRATION_PATH, origin).href, {
        method: "POST",
        body: body.buffer,
        headers: {
          Authorization: `Bearer ${code}`,
          Origin: origin,
          "X-Stella-Organization": organization,
          "Content-Length": String(body.byteLength),
          "Content-Type": upload ? "application/zip" : "application/json",
        },
      }),
    );
  };
};

test("the web queue lists jobs for one owner and supports pause, resume and explicit review", async () => {
  const queue = openQueue(":memory:");
  try {
    const call = setup(queue);
    queue.submit({
      owner: "other",
      archive: new Uint8Array([9]),
      total: 1,
      clients: [null],
    });
    expect((await call({ action: "history" }, "other")).status).toBe(403);
    const bytes = new Uint8Array([1, 2]);
    const submitted = await call(bytes);
    const rows = v.parse(historySchema, await submitted.json());
    expect(rows).toHaveLength(1);
    const [job] = rows;
    if (!job) {
      expect.unreachable("Expected a visible job");
    }
    const { id } = job;
    await call(bytes);
    expect(queue.history(owner)).toHaveLength(1);
    await call({ action: "pause", id });
    expect(queue.next(owner)).toBeNull();
    await call({ action: "resume", id });
    expect(queue.next(owner)?.id).toBe(id);
    queue.begin(id, 0);
    queue.pause(id);
    queue.recover();
    expect((await call({ action: "resume", id })).status).toBe(409);
    expect((await call({ action: "retry", id, position: 1 })).status).toBe(409);
    expect((await call({ action: "retry", id, position: 0 })).status).toBe(200);
    expect(queue.next(owner)?.id).toBe(id);
  } finally {
    queue.close();
  }
});

test("the gateway refuses any request that is not an authorized, sized operator command", async () => {
  const queue = openQueue(":memory:");
  try {
    let uploads = 0;
    const handle = gateway({
      origin,
      organizationId,
      code,
      queue,
      owner,
      enqueue: async () => {
        uploads += 1;
      },
    });
    const send = async (
      changed: Record<string, string>,
      { path = MIGRATION_PATH, method = "POST" } = {},
    ) => {
      const body = JSON.stringify({ action: "history" });
      const response = await handle(
        new Request(new URL(path, origin).href, {
          method,
          ...(method === "POST" && { body }),
          headers: {
            Authorization: `Bearer ${code}`,
            Origin: origin,
            "X-Stella-Organization": organizationId,
            "Content-Length": String(body.length),
            "Content-Type": "application/json",
            ...changed,
          },
        }),
      );
      return response.status;
    };
    expect(await send({})).toBe(200);
    expect(await send({ Authorization: "" })).toBe(403);
    expect(await send({ Authorization: `Bearer ${code}x` })).toBe(403);
    expect(await send({ Authorization: code })).toBe(403);
    expect(await send({ Origin: "https://other.example.test" })).toBe(403);
    expect(await send({ Origin: "null" })).toBe(403);
    expect(await send({ "X-Stella-Organization": "other" })).toBe(403);
    expect(await send({}, { method: "GET" })).toBe(403);
    expect(await send({}, { path: `${MIGRATION_PATH}/jobs` })).toBe(404);
    expect(await send({ "Content-Length": "" })).toBe(411);
    expect(await send({ "Content-Length": "1025" })).toBe(415);
    expect(await send({ "Content-Type": "text/plain" })).toBe(415);
    expect(
      await send({
        "Content-Type": "application/zip",
        "Content-Length": String(MAX_PACKAGE_BYTES + 1),
      }),
    ).toBe(413);
    expect(uploads).toBe(0);
  } finally {
    queue.close();
  }
});

test("archive only targets confirmed worker creates, checkpoints a partial rollback and stops after completion", async () => {
  const queue = openQueue(":memory:");
  try {
    const call = setup(queue);
    const id = queue.submit({
      owner,
      archive: new Uint8Array([1]),
      total: 4,
      clients: [null, null, null],
    });
    queue.next(owner);
    expect((await call({ action: "archive", id })).status).toBe(409);
    queue.begin(id, 0);
    queue.finishMatter(id, 0, "first");
    queue.begin(id, 1);
    queue.finish(id, 1, "manually-matched");
    queue.begin(id, 2);
    queue.finishMatter(id, 2, "second");
    queue.begin(id, 3);
    queue.finish(id, 3, "task");
    expect(queue.requestArchive("other", id)).toBe(false);
    expect((await call({ action: "archive", id })).status).toBe(200);
    const archived: string[] = [];
    const scope = {
      queue,
      owner,
      signal: new AbortController().signal,
      read: async () => ({
        workspaces: archived.map((destination) => ({ id: destination })),
      }),
    };
    await processArchives({
      ...scope,
      archive: async (destination) => {
        if (destination === "second") {
          throw new MigrationError({ message: "Still processing" });
        }
        archived.push(destination);
        throw new MigrationError({ message: "Lost archive response" });
      },
    });
    expect(queue.history(owner)[0]).toMatchObject({
      created: 2,
      archived: 1,
      rollback: "review",
    });
    await call({ action: "archive", id });
    await processArchives({
      ...scope,
      archive: async (destination) => {
        archived.push(destination);
        throw new MigrationError({ message: "Lost archive response" });
      },
    });
    expect(archived).toEqual(["first", "second"]);
    expect(queue.history(owner)[0]).toMatchObject({
      archived: 2,
      rollback: "archived",
    });
    expect((await call({ action: "archive", id })).status).toBe(409);
  } finally {
    queue.close();
  }
});
