import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import {
  mergeSourceLock,
  parseSourceLockJson,
  runMergeDriver,
} from "./merge-i18n-source-lock";

const lockOf = (entries: Record<string, string>) =>
  new Map(Object.entries(entries));

test("merges disjoint additions, updates, and deletions in sorted key order", () => {
  const base = lockOf({
    "a.keep": "Keep",
    "b.deleteOurs": "Delete ours",
    "c.deleteTheirs": "Delete theirs",
    "d.updateOurs": "Old ours",
    "e.updateTheirs": "Old theirs",
  });
  const ours = lockOf({
    "a.keep": "Keep",
    "c.deleteTheirs": "Delete theirs",
    "d.updateOurs": "New ours",
    "e.updateTheirs": "Old theirs",
    "f.addedOurs": "Added ours",
  });
  const theirs = lockOf({
    "a.keep": "Keep",
    "b.deleteOurs": "Delete ours",
    "d.updateOurs": "Old ours",
    "e.updateTheirs": "New theirs",
    "a.addedTheirs": "Added theirs",
  });

  const merged = mergeSourceLock({ base, ours, theirs });
  expect(Result.isOk(merged)).toBe(true);
  if (Result.isOk(merged)) {
    expect([...merged.value.entries()]).toEqual([
      ["a.addedTheirs", "Added theirs"],
      ["a.keep", "Keep"],
      ["d.updateOurs", "New ours"],
      ["e.updateTheirs", "New theirs"],
      ["f.addedOurs", "Added ours"],
    ]);
  }
});

test("converges when both sides make the same edit or deletion", () => {
  const base = lockOf({ "a.same": "Old", "b.gone": "Remove" });
  const ours = lockOf({ "a.same": "New", "c.both": "Same" });
  const theirs = lockOf({ "a.same": "New", "c.both": "Same" });

  const merged = mergeSourceLock({ base, ours, theirs });
  expect(Result.isOk(merged)).toBe(true);
  if (Result.isOk(merged)) {
    expect([...merged.value.entries()]).toEqual([
      ["a.same", "New"],
      ["c.both", "Same"],
    ]);
  }
});

test("fails closed on competing edits or update-vs-delete collisions", () => {
  const base = lockOf({ "a.bothEdit": "Old", "b.editVsDelete": "Old" });
  const ours = lockOf({ "a.bothEdit": "Ours", "b.editVsDelete": "Ours" });
  const theirs = lockOf({ "a.bothEdit": "Theirs" });

  const merged = mergeSourceLock({ base, ours, theirs });
  expect(Result.isError(merged)).toBe(true);
  if (Result.isError(merged)) {
    expect(merged.error.type).toBe("conflict");
    expect(merged.error.keys).toEqual(["a.bothEdit", "b.editVsDelete"]);
  }
});

test("rejects malformed JSON and non-string values", () => {
  expect(Result.isError(parseSourceLockJson("{bad", "base"))).toBe(true);
  expect(Result.isError(parseSourceLockJson('{"a": 123}', "ours"))).toBe(true);
  expect(Result.isError(parseSourceLockJson('["a"]', "theirs"))).toBe(true);
});

test("git merge driver writes merged output on clean merge and leaves ours untouched on conflict", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "i18n-lock-merge-"));
  try {
    const basePath = path.join(dir, "base.json");
    const oursPath = path.join(dir, "ours.json");
    const theirsPath = path.join(dir, "theirs.json");

    writeFileSync(basePath, '{\n  "a": "1"\n}\n');
    writeFileSync(oursPath, '{\n  "a": "1",\n  "b": "2"\n}\n');
    writeFileSync(theirsPath, '{\n  "a": "1",\n  "c": "3"\n}\n');

    const ok = runMergeDriver({ basePath, oursPath, theirsPath });
    expect(Result.isOk(ok)).toBe(true);
    expect(readFileSync(oursPath, "utf-8")).toBe(
      '{\n  "a": "1",\n  "b": "2",\n  "c": "3"\n}\n',
    );

    const conflictOurs = '{\n  "a": "ours"\n}\n';
    writeFileSync(oursPath, conflictOurs);
    writeFileSync(theirsPath, '{\n  "a": "theirs"\n}\n');
    const conflict = runMergeDriver({ basePath, oursPath, theirsPath });
    expect(Result.isError(conflict)).toBe(true);
    expect(readFileSync(oursPath, "utf-8")).toBe(conflictOurs);

    // Object-prototype property names must not be silently dropped during validation.
    writeFileSync(basePath, '{\n  "constructor": "Old"\n}\n');
    const protoOurs = '{\n  "a": "A",\n  "constructor": "Ours"\n}\n';
    writeFileSync(oursPath, protoOurs);
    writeFileSync(theirsPath, '{\n  "b": "B",\n  "constructor": "Theirs"\n}\n');
    const protoConflict = runMergeDriver({ basePath, oursPath, theirsPath });
    expect(Result.isError(protoConflict)).toBe(true);
    if (
      Result.isError(protoConflict) &&
      protoConflict.error.type === "conflict"
    ) {
      expect(protoConflict.error.keys).toEqual(["constructor"]);
    }
    expect(readFileSync(oursPath, "utf-8")).toBe(protoOurs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts.merge-i18n-source-lock.symmetry", async () => {
  const dictArb = fc.dictionary(
    fc.stringMatching(/^[a-z]{1,6}\.[a-z]{1,6}$/u),
    fc.string({ maxLength: 20 }),
    { maxKeys: 12 },
  );
  await assertProperty(
    "scripts.merge-i18n-source-lock.symmetry",
    fc.property(dictArb, dictArb, dictArb, (baseObj, oursObj, theirsObj) => {
      const forward = mergeSourceLock({
        base: lockOf(baseObj),
        ours: lockOf(oursObj),
        theirs: lockOf(theirsObj),
      });
      const reversed = mergeSourceLock({
        base: lockOf(baseObj),
        ours: lockOf(theirsObj),
        theirs: lockOf(oursObj),
      });
      expect(Result.isOk(forward)).toBe(Result.isOk(reversed));
      if (Result.isOk(forward) && Result.isOk(reversed)) {
        expect([...forward.value.entries()]).toEqual([
          ...reversed.value.entries(),
        ]);
      } else if (Result.isError(forward) && Result.isError(reversed)) {
        expect(forward.error.keys).toEqual(reversed.error.keys);
      }
    }),
  );
});
