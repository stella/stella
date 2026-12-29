import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ZipArchive } from "@stll/docx-core/zip";

import { MigrationError, openQueue } from "./queue";
import { decode, drain } from "./worker";
import type * as api from "./writes";

const archive = async () => {
  const zip = new ZipArchive();
  zip.set(
    "matters.json",
    JSON.stringify([{ id: "m", name: "Lease", client: "North" }]),
  );
  zip.set(
    "records.json",
    JSON.stringify([
      {
        kind: "contact",
        id: "p",
        matterId: "m",
        type: "person",
        displayName: "Ada",
      },
      { kind: "document", id: "d", matterId: "m", fileName: "draft.txt" },
    ]),
  );
  zip.set("documents/draft.txt", "draft");
  return new Uint8Array(await zip.generate());
};

const setup = () => {
  const writes: string[] = [];
  const keys: string[] = [];
  const client: Pick<
    typeof api,
    "readCapability" | "validateCapabilities" | "writeLinked" | "createMatter"
  > = {
    validateCapabilities: async () => {},
    readCapability: async (name, input) => {
      if (name === "contacts.list") {
        if (JSON.stringify(input).includes("page2")) {
          return {
            items: [{ displayName: "North", id: "client" }],
            nextCursor: null,
          };
        }
        return { items: [], nextCursor: "page2" };
      }
      const created =
        writes.includes("client") && JSON.stringify(input).includes("active");
      return {
        workspaces: created
          ? [
              {
                id: "workspace",
                name: "Lease",
                reference: null,
                clientId: "client",
              },
            ]
          : [],
        creationCapacity: { limit: 20, canCreate: true },
      };
    },
    createMatter: async (matter) => {
      writes.push(matter.clientId ?? "missing");
      return "workspace";
    },
    writeLinked: async ({
      item,
      workspaceId,
      partialId,
      checkpoint,
      key,
      file,
    }) => {
      keys.push(key);
      if (item.kind === "contact" && !partialId) {
        checkpoint("contact");
        throw new MigrationError({ message: "Link interrupted" });
      }
      writes.push([workspaceId, partialId ?? (await file?.text())].join("/"));
      return item.id;
    },
  };
  return { client, writes, keys };
};

test("a fresh worker recovers receipts and partial records only after explicit reconciliation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "migration-"));
  const database = path.join(dir, "queue.sqlite");
  let queue = openQueue(database);
  try {
    const bytes = await archive();
    const id = queue.submit({
      owner: "org",
      archive: bytes,
      total: 3,
      clients: ["client"],
    });
    const { client, writes, keys } = setup();
    expect(await drain(queue, "other", client)).toBe(0);
    expect(writes).toEqual([]);
    expect(await drain(queue, "org", client)).toBe(1);
    expect(queue.status(id)).toMatchObject({
      state: "review",
      completed: 1,
      pending: 1,
      partial: "contact",
    });
    queue.close();
    queue = openQueue(database);
    queue.resume(id);
    expect(queue.next("org")).toBeNull();
    queue.retry(id, 1);
    expect(await drain(queue, "org", client)).toBe(0);
    expect(queue.status(id)).toMatchObject({
      state: "complete",
      completed: 3,
      pending: null,
      partial: null,
    });
    expect(writes).toEqual(["client", "workspace/contact", "workspace/draft"]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).not.toBe(keys[2]);
    expect(
      queue.submit({
        owner: "org",
        archive: bytes,
        total: 3,
        clients: ["client"],
      }),
    ).toBe(id);
    expect(queue.next("org")).toBeNull();
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a completed job leaves none of its archive in the queue file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "migration-"));
  const database = path.join(dir, "queue.sqlite");
  const queue = openQueue(database);
  try {
    const content = "Draft lease notice ".repeat(4000);
    const id = queue.submit({
      owner: "org",
      archive: new TextEncoder().encode(content),
      total: 1,
      clients: [null],
    });
    const stored = () => readFileSync(database).includes("Draft lease notice");
    expect(stored()).toBe(true);
    queue.next("org");
    queue.begin(id, 0);
    queue.finishMatter(id, 0, "workspace");
    expect(queue.status(id)?.state).toBe("complete");
    expect(stored()).toBe(false);
  } finally {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery distinguishes in-flight writes, paused jobs and safe restarts", () => {
  const queue = openQueue(":memory:");
  try {
    const id = queue.submit({
      owner: "org",
      archive: new Uint8Array([1]),
      total: 2,
      clients: [],
    });
    queue.next("org");
    queue.recover();
    expect(queue.next("org")?.id).toBe(id);
    expect(queue.begin(id, 0)).toBe(true);
    queue.recover();
    expect(queue.status(id)?.state).toBe("review");
    queue.finish(id, 0, "resolved");
    queue.resume(id);
    queue.next("org");
    queue.pause(id);
    expect(queue.begin(id, 1)).toBe(false);
    queue.recover();
    expect(queue.next("org")).toBeNull();
    queue.resume(id);
    expect(queue.next("org")?.id).toBe(id);
    expect(queue.receipts(id)).toEqual([
      { position: 0, destination: "resolved" },
    ]);
  } finally {
    queue.close();
  }
});

test("a lost matter reply remains confirmable when a retry sees the created matter", async () => {
  const queue = openQueue(":memory:");
  try {
    const id = queue.submit({
      owner: "org",
      archive: await archive(),
      total: 3,
      clients: ["client"],
    });
    const { client: base, writes } = setup();
    const client = {
      ...base,
      createMatter: async () => {
        writes.push("client");
        throw new MigrationError({ message: "Reply unavailable" });
      },
    };
    expect(await drain(queue, "org", client)).toBe(1);
    queue.retry(id, 0);
    expect(await drain(queue, "org", client)).toBe(1);
    expect(writes).toEqual(["client"]);
    expect(queue.status(id)).toMatchObject({ pending: 0, state: "review" });
    queue.finish(id, 0, "workspace");
    expect(queue.receipts(id)).toEqual([
      { position: 0, destination: "workspace" },
    ]);
  } finally {
    queue.close();
  }
});

test("explicit matter references are reserved before automatic numbering", async () => {
  const zip = new ZipArchive();
  zip.set(
    "matters.json",
    JSON.stringify([
      { id: "a", name: "One" },
      { id: "b", name: "Two", reference: "001" },
    ]),
  );
  const source = await decode(new Uint8Array(await zip.generate()));
  expect(source.matters.map((row) => row.id)).toEqual(["b", "a"]);
});

test("a new contact matching the submitted name cannot change the approved client", async () => {
  const queue = openQueue(":memory:");
  try {
    const id = queue.submit({
      owner: "org",
      archive: await archive(),
      total: 3,
      clients: ["original"],
    });
    const { client, writes } = setup();
    expect(await drain(queue, "org", client)).toBe(1);
    expect(writes).toEqual([]);
    expect(queue.status(id)?.reason).toContain("Client assignment");
  } finally {
    queue.close();
  }
});
