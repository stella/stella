// Remembers the content hash of each input file beside the file's identity, as
// Git's index does, so an unchanged tree is stat-ed instead of read. A write,
// rename, copy or checkout gives a file another inode or change time, and no
// ordinary tool can set the change time back.
import { Result } from "better-result";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

// A file changed this recently could change again within the file system's
// clock tick, so its hash is used once and not remembered.
export const SETTLED_MS = 2000;

const memoSchema = v.strictObject({
  // The root's own path: a copied memo describes other files.
  root: v.string(),
  files: v.record(v.string(), v.tuple([v.string(), v.string()])),
});

const identityOf = (absolute: string) => {
  const stats = statSync(absolute, { bigint: true });
  return {
    key: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    changedMs: Number(stats.ctimeNs / 1_000_000n),
  };
};

/** Hashes files under `root`, reading only those `file` does not remember. */
export const openInputHashMemo = (
  root: string,
  file: string,
  openedMs = Temporal.Now.instant().epochMilliseconds,
) => {
  const read = Result.try(() =>
    v.parse(memoSchema, JSON.parse(readFileSync(file, "utf-8"))),
  );
  const known = new Map(
    read.isOk() && read.value.root === root
      ? Object.entries(read.value.files)
      : [],
  );
  let added = false;
  return {
    hash: (name: string): string => {
      const absolute = path.join(root, name);
      const before = identityOf(absolute);
      const remembered = known.get(name);
      if (remembered?.[0] === before.key) {
        return remembered[1];
      }
      const hash = sha256Hex(readFileSync(absolute));
      if (
        before.changedMs < openedMs - SETTLED_MS &&
        identityOf(absolute).key === before.key
      ) {
        known.set(name, [before.key, hash]);
        added = true;
      }
      return hash;
    },
    /** Concurrent generators may both save; the later file wins whole. */
    save: () => {
      if (!added) {
        return;
      }
      added = false;
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(
          temporary,
          JSON.stringify({ root, files: Object.fromEntries(known) }),
        );
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
};
