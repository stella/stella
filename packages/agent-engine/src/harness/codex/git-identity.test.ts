import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type GitIdentity,
  readGitIdentity,
  writeGitIdentity,
} from "./git-identity";

const PATH = process.env["PATH"] ?? "";
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const makeHome = (config: string | null) => {
  const home = mkdtempSync(path.join(tmpdir(), "stella-git-home-"));
  folders.push(home);
  if (config !== null) {
    writeFileSync(path.join(home, ".gitconfig"), config);
  }
  return home;
};

const identityIn = async (home: string) =>
  (await readGitIdentity({ HOME: home, PATH })).unwrap();

const written = async (identity: GitIdentity) => {
  const config = (await writeGitIdentity(identity)).unwrap();
  folders.push(config.folder);
  return config;
};

/** Every setting git reads from a file, as git lists them. */
const settingsIn = (file: string) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    ["git", "config", "--file", file, "--null", "--list"],
    { env: { PATH } },
  );
  return exitCode === 0
    ? stdout.toString().split("\0").slice(0, -1)
    : panic(stderr.toString());
};

describe("the member's identity for git in a run", () => {
  test("is the global name and e-mail as git resolves them, and nothing else", async () => {
    const home = makeHome(
      [
        "[user]",
        "\tname = Earlier",
        "\temail = home@example.test",
        "\tsigningkey = synthetic-key",
        "[commit]",
        "\tgpgsign = true",
        "[alias]",
        "\tst = status",
        '[credential "https://member:synthetic-password@git.example.test"]',
        "\thelper = store",
        '[url "https://synthetic-token@git.example.test/"]',
        "\tinsteadOf = example:",
        "[include]",
        "\tpath = included",
      ].join("\n"),
    );
    writeFileSync(path.join(home, "included"), "[user]\n\tname = Included\n");
    const identity = await identityIn(home);
    expect(identity).toEqual({
      "user.name": "Included",
      "user.email": "home@example.test",
    });
    const { folder, file } = await written(identity ?? {});
    expect(settingsIn(file)).toEqual([
      "user.name\nIncluded",
      "user.email\nhome@example.test",
    ]);
    if (process.platform !== "win32") {
      expect(statSync(folder).mode.toString(8)).toEndWith("700");
    }
  });

  test.each([
    'Quoted "Name"',
    '"',
    "Back\\slash\\",
    '\\"\n[alias]\n\tx = !false',
    "Line\nhelper = !false\n[include]\npath = other",
    "Return\r\n[core]\r\nhooksPath = other",
    " # not a comment ; either ",
    "\ttabs\t",
    "Žofie 王 𝒜",
    "",
  ])(
    "a value adds no other setting and is read back as it was: %j",
    async (value) => {
      const identity = { "user.name": value, "user.email": value };
      const { file } = await written(identity);
      expect(settingsIn(file)).toEqual([
        `user.name\n${value}`,
        `user.email\n${value}`,
      ]);
      // The same value survives the way out of the member's config.
      const read = await readGitIdentity({
        HOME: makeHome(null),
        PATH,
        GIT_CONFIG_GLOBAL: file,
      });
      expect(read.unwrap()).toEqual(identity);
    },
  );

  test("is found when the environment spells the variable Path, as on Windows", async () => {
    const home = makeHome("[user]\n\tname = Home\n");
    const read = await readGitIdentity({ HOME: home, Path: PATH }, ";");
    expect(read.unwrap()).toEqual({ "user.name": "Home" });
  });

  test("is absent without a global config, an identity in it, or git", async () => {
    expect(await identityIn(makeHome(null))).toBeNull();
    expect(await identityIn(makeHome("[alias]\n\tst = status\n"))).toBeNull();
    const home = makeHome("[user]\n\tname = Home\n");
    const read = await readGitIdentity({ HOME: home, PATH: home });
    expect(read.unwrap()).toBeNull();
  });

  test.skipIf(process.platform !== "darwin")(
    "is absent when the developer tools are, without starting their launcher",
    async () => {
      const home = makeHome("[user]\n\tname = Home\n");
      const env = { HOME: home, PATH: "/usr/bin" };
      const installed = await readGitIdentity(env);
      expect(installed.unwrap()).toEqual({ "user.name": "Home" });
      const missing = await readGitIdentity({ ...env, DEVELOPER_DIR: home });
      expect(missing.unwrap()).toBeNull();
    },
  );

  test("a config git cannot read is an error, not an absent identity", async () => {
    const read = await readGitIdentity({ HOME: makeHome("[user\n"), PATH });
    expect(Result.isError(read)).toBe(true);
  });

  test.skipIf(process.platform === "win32")(
    "a git that does not answer is given up on",
    async () => {
      const home = makeHome(null);
      const bin = path.join(home, "bin");
      mkdirSync(bin);
      // The sleep outlives the shell and keeps its output open.
      writeFileSync(path.join(bin, "git"), "#!/bin/sh\n/bin/sleep 6\n");
      chmodSync(path.join(bin, "git"), 0o755);
      const read = await readGitIdentity({ HOME: home, PATH: bin });
      // The deadline itself, whatever code the stopped command exits with.
      expect(read).toMatchObject({
        error: { cause: { cause: { name: "TimeoutError" } } },
      });
    },
  );
});
