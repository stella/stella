import { beforeEach, expect, mock, test } from "bun:test";

import "@/test-support/device-modules";
import type { StoredSession } from "@/connection/session";

/** The phone's files, in memory: each path's content, and those that cannot be read now. */
const content = new Map<string, string>();
const busy = new Set<string>();

class Entry {
  readonly path: string;
  constructor(parent: string | Entry, name?: string) {
    const base = typeof parent === "string" ? parent : parent.path;
    this.path = name === undefined ? base : `${base}/${name}`;
  }
  get name() {
    return this.path.slice(this.path.lastIndexOf("/") + 1);
  }
  delete() {
    for (const path of content.keys()) {
      if (path === this.path || path.startsWith(`${this.path}/`)) {
        content.delete(path);
      }
    }
  }
}
class MemoryFile extends Entry {
  get exists() {
    return content.has(this.path);
  }
  async text() {
    const text = content.get(this.path);
    if (text === undefined || busy.has(this.path)) {
      throw new TypeError("the file cannot be read now");
    }
    return await Promise.resolve(text);
  }
  writeSync(text: string) {
    content.set(this.path, text);
  }
}
class MemoryDirectory extends Entry {
  create() {
    return undefined;
  }
  list() {
    const inside = [...content.keys()].filter((path) =>
      path.startsWith(`${this.path}/`),
    );
    const names = new Set(
      inside.map((path) =>
        path.slice(this.path.length + 1).replace(/\/.*$/u, ""),
      ),
    );
    return [...names].map((name) =>
      content.has(`${this.path}/${name}`)
        ? new MemoryFile(this, name)
        : new MemoryDirectory(this, name),
    );
  }
}
void mock.module("expo-file-system", () => ({
  Directory: MemoryDirectory,
  File: MemoryFile,
  Paths: { cache: "cache", document: "document" },
}));
const { forgetKeptDictations, listKeptDictations } =
  await import("./kept-dictation-files");

const ROOT = "document/dictation-kept";
const session = (userId: string): StoredSession => ({
  clientId: "client",
  issuer: "https://stella.example.com",
  refreshToken: "synthetic",
  resource: "https://stella.example.com",
  serverUrl: "https://stella.example.com",
  signInId: "sign-in",
  tokenEndpoint: "https://stella.example.com/token",
  userId,
});

const keep = (id: string, description: string | undefined) => {
  content.set(`${ROOT}/${id}/0.m4a`, "sound");
  if (description !== undefined) {
    content.set(`${ROOT}/${id}/dictation.json`, description);
  }
};
const describedFor = (id: string, userId: string) =>
  JSON.stringify({
    id,
    serverUrl: "https://stella.example.com",
    userId,
    field: "document",
    matterId: null,
    modelId: null,
    locale: "en",
    cleanup: true,
    keptAt: 1,
    state: {
      type: "waiting",
      pieces: [{ type: "audio", file: "0.m4a" }],
      refused: false,
    },
  });
const onPhone = () => new MemoryDirectory(ROOT).list().map(({ name }) => name);
const listed = async () =>
  (await listKeptDictations()).unwrap().kept.map(({ id }) => id);

beforeEach(() => {
  content.clear();
  busy.clear();
});

test("at sign-out the account's own go and another account's stay", async () => {
  keep("mine", describedFor("mine", "me"));
  keep("theirs", describedFor("theirs", "them"));
  await forgetKeptDictations("signed-out", session("me"));
  expect(onPhone()).toEqual(["theirs"]);
});

test("those that name no account go too, a newer build's by its account", async () => {
  keep("without", undefined);
  keep("broken", "{");
  const newer = { serverUrl: "https://stella.example.com", later: true };
  keep("newer-mine", JSON.stringify({ ...newer, userId: "me" }));
  keep("newer-theirs", JSON.stringify({ ...newer, userId: "them" }));
  await forgetKeptDictations("signed-out", session("me"));
  expect(onPhone()).toEqual(["newer-theirs"]);
});

test("those it cannot read are counted, as signing out deletes them too", async () => {
  keep("mine", describedFor("mine", "me"));
  keep("without", undefined);
  keep("broken", "{");
  const { kept, unread } = (await listKeptDictations()).unwrap();
  expect(kept.map(({ id }) => id)).toEqual(["mine"]);
  expect(unread).toBe(2);
});

test("one that cannot be read now stays, and goes before it could show", async () => {
  keep("mine", describedFor("mine", "me"));
  busy.add(`${ROOT}/mine/dictation.json`);
  await forgetKeptDictations("signed-out", session("me"));
  expect(onPhone()).toEqual(["mine"]);
  expect(await listed()).toEqual([]);
  expect(onPhone()).toEqual(["mine"]);

  busy.clear();
  expect(await listed()).toEqual([]);
  expect(onPhone()).toEqual([]);
});

test("one that could not be read and proves another account's shows again", async () => {
  keep("theirs", describedFor("theirs", "them"));
  busy.add(`${ROOT}/theirs/dictation.json`);
  await forgetKeptDictations("signed-out", session("me"));
  busy.clear();
  expect(await listed()).toEqual(["theirs"]);
  expect(onPhone()).toEqual(["theirs"]);
  expect(content.has(`${ROOT}/theirs/forget.json`)).toBe(false);
});
