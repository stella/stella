import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { loadableSkillFolders } from "./skill-folders";

const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const tempRoot = () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "stella-skill-folders-")),
  );
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const writeSkill = (folder: string, name: string, body = "Instructions.\n") => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, "SKILL.md"),
    `---\nname: ${name}\n---\n${body}`,
  );
  return { name, path: folder };
};

describe("loadableSkillFolders", () => {
  test("loads a valid canonical skill folder", async () => {
    const root = tempRoot();
    const skill = writeSkill(path.join(root, "lease-review"), "lease-review");

    expect(await loadableSkillFolders([skill])).toEqual([skill]);
  });

  test("rejects a folder whose ancestor directory is a symlink", async () => {
    const root = tempRoot();
    const realHolder = path.join(root, "real-holder");
    const linkHolder = path.join(root, "link-holder");
    const realSkill = writeSkill(path.join(realHolder, "alpha"), "alpha");
    symlinkSync(realHolder, linkHolder, "dir");

    // Path through the symlink ancestor is not canonical, even though
    // `lstat` on the leaf folder and `SKILL.md` both see regular entries.
    const throughLink = {
      name: "alpha",
      path: path.join(linkHolder, "alpha"),
    };
    expect(await loadableSkillFolders([throughLink])).toEqual([]);
    expect(await loadableSkillFolders([realSkill])).toEqual([realSkill]);
  });

  test("rejects a folder whose ancestor was swapped for a symlink after listing", async () => {
    const root = tempRoot();
    const holder = path.join(root, "holder");
    const elsewhere = path.join(root, "elsewhere");
    const listed = writeSkill(path.join(holder, "alpha"), "alpha");
    writeSkill(path.join(elsewhere, "alpha"), "alpha");

    expect(await loadableSkillFolders([listed])).toEqual([listed]);

    const moved = path.join(root, "moved");
    renameSync(holder, moved);
    symlinkSync(elsewhere, holder, "dir");

    expect(await loadableSkillFolders([listed])).toEqual([]);
  });

  test("rejects a symlinked folder and a symlinked SKILL.md", async () => {
    const root = tempRoot();
    const real = writeSkill(path.join(root, "real"), "alpha");
    const linkedFolder = path.join(root, "linked-folder");
    symlinkSync(real.path, linkedFolder, "dir");

    const linkedSkillDir = path.join(root, "linked-skill");
    mkdirSync(linkedSkillDir);
    symlinkSync(
      path.join(real.path, "SKILL.md"),
      path.join(linkedSkillDir, "SKILL.md"),
      "file",
    );

    expect(
      await loadableSkillFolders([
        { name: "alpha", path: linkedFolder },
        { name: "alpha", path: linkedSkillDir },
      ]),
    ).toEqual([]);
  });

  test("accepts SKILL.md at the 1 MiB limit and rejects one byte larger", async () => {
    const root = tempRoot();
    const header = "---\nname: exact-size\n---\n";
    const exactBody = "a".repeat(MAX_SKILL_FILE_BYTES - header.length);
    const exact = writeSkill(
      path.join(root, "exact-size"),
      "exact-size",
      exactBody,
    );
    const oversizedHeader = "---\nname: too-big\n---\n";
    const oversized = writeSkill(
      path.join(root, "too-big"),
      "too-big",
      "a".repeat(MAX_SKILL_FILE_BYTES - oversizedHeader.length + 1),
    );

    expect(await loadableSkillFolders([exact, oversized])).toEqual([exact]);
  });

  test("rejects mismatched header names, Windows reserved names, and deduplicates case-insensitively", async () => {
    const root = tempRoot();
    const mismatched = writeSkill(path.join(root, "renamed"), "other-name");
    const reserved = writeSkill(path.join(root, "con-dir"), "CON");
    const first = writeSkill(path.join(root, "first"), "Review");
    const duplicate = writeSkill(path.join(root, "second"), "review");

    expect(
      await loadableSkillFolders([
        { name: "renamed", path: mismatched.path },
        reserved,
        first,
        duplicate,
      ]),
    ).toEqual([first]);
  });

  test("panics on a relative folder path", async () => {
    const error = await rejectionOf(
      loadableSkillFolders([{ name: "alpha", path: "relative/alpha" }]),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : "").toContain(
      "Skill folders: a skill folder must be an absolute path",
    );
  });
});
