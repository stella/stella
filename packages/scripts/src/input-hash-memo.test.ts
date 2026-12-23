import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { openInputHashMemo, SETTLED_MS } from "./input-hash-memo";

test("remembers settled files and rereads every kind of change", () => {
  const root = mkdtempSync(path.join(tmpdir(), "input-hash-memo-"));
  const memoFile = path.join(root, ".cache/memo.json");
  const at = (name: string) => path.join(root, name);
  // The files are written now; the memo is asked at a later time.
  const hashOf = (name: string, laterMs = SETTLED_MS * 2) => {
    const memo = openInputHashMemo(
      root,
      memoFile,
      statSync(at(name)).ctimeMs + laterMs,
    );
    const hash = memo.hash(name);
    memo.save();
    return hash;
  };
  try {
    writeFileSync(at("a.ts"), "one");
    expect(hashOf("a.ts", 0)).toBe(sha256Hex("one"));
    // Just written: used, not remembered.
    expect(existsSync(memoFile)).toBe(false);
    expect(hashOf("a.ts")).toBe(sha256Hex("one"));

    // The remembered hash is the one used, for this root only.
    const saved = readFileSync(memoFile, "utf-8");
    const planted = saved.replace(sha256Hex("one"), "planted");
    writeFileSync(memoFile, planted);
    expect(hashOf("a.ts")).toBe("planted");
    writeFileSync(memoFile, planted.replace(root, "/other"));
    expect(hashOf("a.ts")).toBe(sha256Hex("one"));
    writeFileSync(memoFile, "{");
    expect(hashOf("a.ts")).toBe(sha256Hex("one"));

    // Same size, and the modification time put back.
    const { atime, mtime } = statSync(at("a.ts"));
    writeFileSync(at("a.ts"), "two");
    utimesSync(at("a.ts"), atime, mtime);
    expect(statSync(at("a.ts")).mtime).toEqual(mtime);
    expect(hashOf("a.ts")).toBe(sha256Hex("two"));

    // Another file moved into place with the old times.
    hashOf("a.ts");
    writeFileSync(at("b.ts"), "six");
    utimesSync(at("b.ts"), atime, mtime);
    renameSync(at("b.ts"), at("a.ts"));
    expect(hashOf("a.ts")).toBe(sha256Hex("six"));
    copyFileSync(at("a.ts"), at("c.ts"));
    expect(hashOf("c.ts")).toBe(sha256Hex("six"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
