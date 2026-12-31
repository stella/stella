import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

const SCRIPT = path.join(import.meta.dir, "publish-cli-release.sh");
const TAG = "cli-v12.0.0";
const SHA = "a".repeat(40);
const EXECUTABLES = [
  "stella-darwin-arm64",
  "stella-darwin-x64",
  "stella-linux-arm64",
  "stella-linux-x64",
  "stella-windows-x64.exe",
];

const releaseSchema = v.object({
  id: v.number(),
  tag_name: v.string(),
  draft: v.boolean(),
  assets: v.array(
    v.object({ name: v.string(), state: v.string(), digest: v.string() }),
  ),
});
type Release = v.InferOutput<typeof releaseSchema>;

const checksums = (content: (name: string) => string) =>
  EXECUTABLES.map((name) => `${sha256Hex(content(name))}  ${name}\n`).join("");

const release = (
  draft: boolean,
  content: (name: string) => string,
  names = [...EXECUTABLES, "checksums.txt"],
): Release => ({
  id: 7,
  tag_name: TAG,
  draft,
  assets: names.map((name) => ({
    name,
    state: "uploaded",
    digest: `sha256:${sha256Hex(name === "checksums.txt" ? checksums(content) : content(name))}`,
  })),
});

// GitHub as a folder: releases.json is the release list, files/ the assets.
const GITHUB = String.raw`
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
const root = import.meta.dirname;
const args = process.argv.slice(2);
appendFileSync(path.join(root, "calls"), JSON.stringify(args) + "\n");
const list = path.join(root, "releases.json");
const releases = JSON.parse(readFileSync(list, "utf-8"));
const save = (next) => writeFileSync(list, JSON.stringify(next));
const option = (name) => args[args.indexOf(name) + 1];
const [group, action, tag] = args;
const world = JSON.parse(readFileSync(path.join(root, "world.json"), "utf-8"));
const { failOn, tagTarget } = world;
const tagNames = (commit) => writeFileSync(path.join(root, "world.json"), JSON.stringify({ ...world, tagTarget: commit }));
if (failOn !== undefined && args.join(" ").includes(failOn)) process.exit(1);
if (group === "api" && args.includes("DELETE")) {
  save(releases.filter((entry) => !args.at(-1).endsWith("/releases/" + entry.id)));
} else if (group === "api" && args.some((arg) => arg.includes("/matching-refs/"))) {
  if (tagTarget !== undefined) console.log(tagTarget);
} else if (group === "api") {
  console.log(JSON.stringify([releases]));
} else if (action === "create") {
  // gh refuses --verify-tag without the tag; the tag of a draft appears with its publication.
  if (args.includes("--verify-tag") && tagTarget === undefined) process.exit(1);
  if (args.includes("--target")) writeFileSync(path.join(root, "target"), option("--target"));
  save([...releases, { id: 8, tag_name: tag, draft: args.includes("--draft"), assets: [] }]);
} else if (action === "view") {
  console.log(releases.find((entry) => entry.tag_name === tag).assets.map(({ name }) => name).join("\n"));
} else if (action === "upload") {
  const file = args.at(-1);
  const name = path.basename(file);
  copyFileSync(file, path.join(root, "files", name));
  const digest = "sha256:" + createHash("sha256").update(readFileSync(file)).digest("hex");
  save(releases.map((entry) => entry.tag_name === tag ? { ...entry, assets: [...entry.assets, { name, state: "uploaded", digest }] } : entry));
} else if (action === "download") {
  mkdirSync(option("--dir"), { recursive: true });
  copyFileSync(path.join(root, "files", option("--pattern")), path.join(option("--dir"), option("--pattern")));
} else if (action === "edit") {
  if (world.tagAfter !== undefined) tagNames(world.tagAfter);
  else if (tagTarget === undefined) tagNames(readFileSync(path.join(root, "target"), "utf-8"));
  save(releases.map((entry) => entry.tag_name === tag ? { ...entry, draft: !args.includes("--draft=false") } : entry));
} else process.exit(98);
`;

type World = {
  releases?: readonly Release[];
  /** Content of the files already served by GitHub. */
  served?: (name: string) => string;
  missing?: string;
  failOn?: string;
  tagTarget?: string;
  /** The commit the tag names once the release is public. */
  tagAfter?: string;
  /** HTTP status of the version on npm. */
  npm?: string;
};

const run = (command: "check" | "state" | "publish", world: World = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), "cli-release-"));
  const files = path.join(root, "files");
  const built = path.join(root, "native-cli");
  mkdirSync(files);
  mkdirSync(built);
  const content = (name: string) => `new ${name}`;
  for (const name of EXECUTABLES) {
    if (name !== world.missing) {
      writeFileSync(path.join(built, name), content(name));
    }
  }
  writeFileSync(path.join(built, "checksums.txt"), checksums(content));
  if (world.served !== undefined) {
    writeFileSync(path.join(files, "checksums.txt"), checksums(world.served));
  }
  writeFileSync(
    path.join(root, "releases.json"),
    JSON.stringify(world.releases ?? []),
  );
  writeFileSync(
    path.join(root, "world.json"),
    JSON.stringify({
      failOn: world.failOn,
      tagTarget: world.tagTarget,
      tagAfter: world.tagAfter,
    }),
  );
  writeFileSync(path.join(root, "github.mjs"), GITHUB);
  const gh = path.join(root, "gh-retry.sh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash\nexec "${process.execPath}" "${path.join(root, "github.mjs")}" "$@"\n`,
  );
  chmodSync(gh, 0o755);
  const curl = path.join(root, "curl");
  writeFileSync(
    curl,
    `#!/usr/bin/env bash
[[ "$*" == *"/@stll/cli/latest"* ]] || { printf '${world.npm ?? "404"}'; exit 0; }
[[ '${world.npm ?? "200"}' == 200 ]] || exit 22
while [[ "$1" != --output ]]; do shift; done
printf '{"version":"12.0.0"}' > "$2"
`,
  );
  chmodSync(curl, 0o755);
  const result = Bun.spawnSync(
    [
      "bash",
      SCRIPT,
      command,
      "stella/stella",
      ...(command === "check" ? [] : [TAG, SHA]),
      ...(command === "publish" ? [built] : []),
    ],
    {
      env: {
        ...process.env,
        PATH: `${root}:${process.env["PATH"] ?? ""}`,
        GH_RETRY_SCRIPT: gh,
      },
    },
  );
  const calls = path.join(root, "calls");
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
    releases: v.parse(
      v.array(releaseSchema),
      JSON.parse(readFileSync(path.join(root, "releases.json"), "utf-8")),
    ),
    writes: (existsSync(calls) ? readFileSync(calls, "utf-8") : "")
      .split("\n")
      .filter(Boolean)
      .map((line) => v.parse(v.array(v.string()), JSON.parse(line)))
      .filter(
        (args) =>
          args.includes("DELETE") ||
          ["create", "edit", "upload"].includes(args[1] ?? ""),
      ),
    expected: release(false, content),
  };
};

const old = (name: string) => `old ${name}`;

test("a new version becomes public with every file and never moves Latest", () => {
  const { exitCode, releases, writes, expected } = run("publish");
  expect(exitCode).toBe(0);
  expect(releases).toHaveLength(1);
  expect(releases[0]?.draft).toBe(false);
  expect(new Set(releases[0]?.assets)).toEqual(new Set(expected.assets));
  for (const args of writes) {
    if (args[1] === "create" || args[1] === "edit") {
      expect(args).toContain("--latest=false");
    }
  }
  expect(writes.at(-1)?.[1]).toBe("edit");
});

test("the release takes its commit from the tag, and names one only without a tag", () => {
  const created = (world: World) => {
    const result = run("publish", world);
    expect(result.exitCode).toBe(0);
    expect(result.releases[0]?.draft).toBe(false);
    return result.writes.find((args) => args[1] === "create") ?? [];
  };
  const tagged = created({ tagTarget: SHA });
  expect(tagged).toContain("--verify-tag");
  expect(tagged).not.toContain("--target");
  const untagged = created({});
  expect(untagged).not.toContain("--verify-tag");
  expect(untagged[untagged.indexOf("--target") + 1]).toBe(SHA);
});

test("a tag that names another commit after publication fails the run", () => {
  const other = "b".repeat(40);
  const result = run("publish", { tagTarget: SHA, tagAfter: other });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`names ${other}`);
});

test("a public release keeps its files when a run brings other ones", () => {
  const releases = [release(false, old)];
  const result = run("publish", { releases, served: old });
  expect(result.exitCode).toBe(0);
  expect(result.writes).toEqual([]);
  expect(result.releases).toEqual(releases);
  expect(run("state", { releases, served: old }).stdout).toBe("published");
});

test("a draft left by an earlier run starts over with this run's files", () => {
  const result = run("publish", {
    releases: [release(true, old, ["stella-darwin-arm64", "checksums.txt"])],
    served: old,
  });
  expect(result.exitCode).toBe(0);
  expect(result.releases).toHaveLength(1);
  expect(result.releases[0]?.id).toBe(8);
  expect(result.releases[0]?.draft).toBe(false);
});

// A job without write access cannot see a draft, so it reads one as absent.
test("the state of a draft is the state of no release", () => {
  for (const npm of ["200", "404"]) {
    const absent = run("state", { npm });
    const draft = run("state", {
      npm,
      releases: [release(true, old)],
      served: old,
    });
    expect(absent.exitCode).toBe(0);
    expect(draft.exitCode).toBe(0);
    expect(draft.stdout).toBe(absent.stdout);
  }
});

test("a public release without every verified file is refused, not repaired", () => {
  const incomplete = release(false, old, EXECUTABLES);
  const wrong = release(false, (name) => `other ${name}`);
  for (const entry of [incomplete, wrong]) {
    for (const command of ["state", "publish"] as const) {
      const result = run(command, { releases: [entry], served: old });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("publish a new CLI version");
      expect(result.writes).toEqual([]);
    }
  }
});

for (const [name, world] of [
  ["a missing platform", { missing: "stella-windows-x64.exe" }],
  ["an unreadable release list", { failOn: "releases?per_page" }],
  ["an unreadable npm", { npm: "503" }],
  ["a tag on another commit", { tagTarget: "b".repeat(40) }],
] satisfies [string, World][]) {
  test(`${name} stops before any write`, () => {
    const result = run("publish", world);
    expect(result.exitCode).not.toBe(0);
    expect(result.writes).toEqual([]);
  });
}

test("a version npm serves without a release never gets files", () => {
  for (const world of [
    { npm: "200" },
    { npm: "200", releases: [release(true, old)], served: old },
    { npm: "200", tagTarget: "b".repeat(40) },
  ]) {
    expect(run("state", world).stdout).toBe("none");
    const result = run("publish", world);
    expect(result.exitCode).toBe(0);
    expect(result.writes).toEqual([]);
  }
});

test("a version npm lacks is only taken from the commit of its tag", () => {
  const releases = [release(false, old)];
  const later = { releases, served: old, tagTarget: "b".repeat(40) };
  expect(run("state", later).stderr).toContain("publish a new CLI version");
  expect(run("state", { ...later, tagTarget: SHA }).stdout).toBe("published");
  // A later stella release may carry a CLI version that npm serves.
  expect(run("state", { ...later, npm: "200" }).stdout).toBe("published");
});

test("the hourly check wants a complete release for npm's latest version", () => {
  const earlier = { ...release(false, old), id: 6, tag_name: "cli-v11.9.0" };
  const passes = (world: World) => run("check", world).exitCode === 0;
  expect(passes({ releases: [release(false, old)], served: old })).toBe(true);
  expect(run("check").stdout).toBe("No CLI release exists yet");
  expect(run("check", { releases: [earlier] }).stderr).toContain(
    `${TAG} is not public`,
  );
  expect(passes({ releases: [earlier, release(true, old)], served: old })).toBe(
    false,
  );
  expect(
    passes({ releases: [release(false, old, EXECUTABLES)], served: old }),
  ).toBe(false);
  expect(passes({ npm: "503" })).toBe(false);
  expect(passes({ failOn: "releases?per_page" })).toBe(false);
});

test("a failed upload leaves the version unpublished", () => {
  const result = run("publish", { failOn: "stella-windows-x64.exe" });
  expect(result.exitCode).not.toBe(0);
  expect(result.releases[0]?.draft).toBe(true);
});

test("npm's 404 is an answer, and a dropped connection is asked again", async () => {
  const real = Bun.which("curl") ?? panic("curl is missing");
  for (const { drops, requests } of [
    { drops: 0, requests: 1 },
    { drops: 1, requests: 2 },
  ]) {
    let seen = 0;
    const npm = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          seen += 1;
          if (seen > drops) {
            socket.write(
              "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
          }
          socket.end();
        },
      },
    });
    const root = mkdtempSync(path.join(tmpdir(), "cli-release-npm-"));
    const executable = (name: string, line: string) => {
      const file = path.join(root, name);
      writeFileSync(file, `#!/usr/bin/env bash\n${line}\n`);
      chmodSync(file, 0o755);
      return file;
    };
    const address = `http://127.0.0.1:${npm.port}`;
    executable(
      "curl",
      `exec "${real}" --noproxy '*' "\${@/https:\\/\\/registry.npmjs.org/${address}}"`,
    );
    const gh = executable(
      "gh-retry.sh",
      `[[ "$*" == *matching-refs* ]] || echo '[[]]'`,
    );
    const child = Bun.spawn(
      ["bash", SCRIPT, "state", "stella/stella", TAG, SHA],
      {
        env: {
          ...process.env,
          PATH: `${root}:${process.env["PATH"] ?? ""}`,
          GH_RETRY_SCRIPT: gh,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stdout = await new Response(child.stdout).text();
    const exitCode = await child.exited;
    npm.stop(true);
    expect({ exitCode, stdout: stdout.trim(), seen }).toEqual({
      exitCode: 0,
      stdout: "pending",
      seen: requests,
    });
  }
});
