import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createDeterministicZip } from "./zip";

type FixtureFile = {
  readonly content: string | Uint8Array;
  readonly mtimeSeconds: number;
  readonly relPath: string;
};

const writeTree = async (
  root: string,
  files: readonly FixtureFile[],
): Promise<void> => {
  for (const file of files) {
    const fullPath = path.join(root, file.relPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await Bun.write(fullPath, file.content);
    await utimes(fullPath, file.mtimeSeconds, file.mtimeSeconds);
  }
};

const listExtracted = async (dir: string, prefix = ""): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const child of await listExtracted(full, rel)) {
        files.push(child);
      }
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.toSorted();
};

describe("createDeterministicZip", () => {
  test("produces identical bytes regardless of file order, excludes unwanted files, and round-trips through unzip", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "extension-zip-test-"));
    try {
      const dirA = path.join(workDir, "a");
      const dirB = path.join(workDir, "b");
      const extractDir = path.join(workDir, "extracted");
      const zipPath = path.join(workDir, "archive.zip");

      const included: readonly FixtureFile[] = [
        {
          content: '{"manifest_version":3}',
          mtimeSeconds: 1_700_000_000,
          relPath: "manifest.json",
        },
        {
          content: "",
          mtimeSeconds: 1_700_000_100,
          relPath: "empty.txt",
        },
        {
          content: "Příliš žluťoučký kůň úpěl ďábelské ódy €",
          mtimeSeconds: 1_700_000_200,
          relPath: "český/naïve-€-file.txt",
        },
        {
          content: new Uint8Array([0, 1, 2, 3, 254, 255]),
          mtimeSeconds: 1_700_000_300,
          relPath: "bin/raw.bin",
        },
        {
          content: "stella-extension-compressible-line\n".repeat(500),
          mtimeSeconds: 1_700_000_400,
          relPath: "compressible.txt",
        },
      ];

      const excluded: readonly FixtureFile[] = [
        { content: "junk", mtimeSeconds: 1_700_000_000, relPath: ".DS_Store" },
        {
          content: "secret",
          mtimeSeconds: 1_700_000_000,
          relPath: ".hidden/ignored.txt",
        },
        {
          content: "{}",
          mtimeSeconds: 1_700_000_000,
          relPath: "background.js.map",
        },
        {
          content: "export const x = 1;",
          mtimeSeconds: 1_700_000_000,
          relPath: "src.ts",
        },
        {
          content: "export const App = () => null;",
          mtimeSeconds: 1_700_000_000,
          relPath: "view.tsx",
        },
      ];

      await writeTree(dirA, [...included, ...excluded]);
      // Opposite order and different mtimes must yield identical archive bytes.
      await writeTree(
        dirB,
        included.toReversed().map((file) => ({
          ...file,
          mtimeSeconds: file.mtimeSeconds + 86_400,
        })),
      );

      const zipA = await createDeterministicZip(dirA);
      const zipB = await createDeterministicZip(dirB);
      expect(Buffer.compare(zipA, zipB)).toBe(0);
      // The archive must be much smaller than the 17.5 KB compressible file,
      // proving METHOD_DEFLATE was exercised rather than store-only.
      expect(zipA.byteLength).toBeLessThan(4000);

      await Bun.write(zipPath, zipA);
      await mkdir(extractDir, { recursive: true });

      const testRun = Bun.spawnSync(["unzip", "-t", zipPath]);
      expect(testRun.exitCode, testRun.stderr.toString()).toBe(0);

      const extractRun = Bun.spawnSync([
        "unzip",
        "-q",
        zipPath,
        "-d",
        extractDir,
      ]);
      expect(extractRun.exitCode, extractRun.stderr.toString()).toBe(0);

      const extractedPaths = await listExtracted(extractDir);
      expect(extractedPaths).toEqual(
        included.map((file) => file.relPath).toSorted(),
      );

      for (const file of included) {
        const actual = new Uint8Array(
          await readFile(path.join(extractDir, file.relPath)),
        );
        const expected =
          typeof file.content === "string"
            ? new TextEncoder().encode(file.content)
            : file.content;
        expect(Buffer.compare(actual, expected), file.relPath).toBe(0);
      }
    } finally {
      await rm(workDir, { force: true, recursive: true });
    }
  });
});
