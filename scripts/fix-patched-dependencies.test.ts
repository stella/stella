import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  applyPatchRekeys,
  patchFileFor,
  type PatchRekey,
  UNPATCHED_COPIES_FILE,
} from "./check-patched-dependencies";
import {
  chunkRenames,
  type PackageSource,
  type PortOutcome,
  type PortPatchArgs,
  portPatchWithBun,
  renameChunks,
  runFixPatchedDependencies,
} from "./fix-patched-dependencies";

const NAME = "@scope/patched";
const OLD_FILE = patchFileFor(NAME, "1.0.3");
const NEW_FILE = patchFileFor(NAME, "1.0.4");
const OLD_PATCH = "diff --git a/index.js b/index.js\n-old\n+patched\n";
const PORTED_PATCH = "diff --git a/index.js b/index.js\n-new\n+patched\n";

const MANIFEST = `{
  "name": "root",
  "patchedDependencies": {
    "other@2.0.0": "patches/other@2.0.0.patch",
    "${NAME}@1.0.3": "${OLD_FILE}"
  }
}
`;

const lockfile = ({
  version,
  patches,
  peers = {},
  reversePeers = {},
}: {
  version: string;
  patches: Record<string, string>;
  peers?: Record<string, string>;
  reversePeers?: Record<string, string>;
}) =>
  `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "root" } },
  "patchedDependencies": {
${Object.entries(patches)
  .map(([key, file]) => `    "${key}": "${file}",\n`)
  .join("")}  },
  "packages": {
    "${NAME}": ["${NAME}@${version}", "", { "peerDependencies": ${JSON.stringify(peers)} }, "sha512-AAAA=="],
    "other": ["other@2.0.0", "", { "peerDependencies": ${JSON.stringify(reversePeers)} }, "sha512-AAAA=="],
  },
}
`;

const UNCHANGED_LOCK = lockfile({
  version: "1.0.3",
  patches: {
    "other@2.0.0": "patches/other@2.0.0.patch",
    [`${NAME}@1.0.3`]: OLD_FILE,
  },
});

/** Dependabot's lockfile: the package moved, and bun dropped its patch. */
const BUMPED_LOCK = lockfile({
  peers: { other: "^2.0.0" },
  reversePeers: { [NAME]: "^1.0.3" },
  version: "1.0.4",
  patches: { "other@2.0.0": "patches/other@2.0.0.patch" },
});

describe("runFixPatchedDependencies", () => {
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "patch-fix-"));
    await mkdir(path.join(root, "scripts"));
    await Bun.write(path.join(root, "package.json"), MANIFEST);
    await Bun.write(path.join(root, UNPATCHED_COPIES_FILE), '{"copies":[]}');
    await Bun.write(path.join(root, OLD_FILE), OLD_PATCH);
    await Bun.write(path.join(root, "patches/other@2.0.0.patch"), "other\n");
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  const read = async (file: string) =>
    await Bun.file(path.join(root, file)).text();

  /** Records the moved key in bun.lock, as bun install --lockfile-only does. */
  const refresh = async () => {
    await Bun.write(
      path.join(root, "bun.lock"),
      lockfile({
        version: "1.0.4",
        patches: {
          "other@2.0.0": "patches/other@2.0.0.patch",
          [`${NAME}@1.0.4`]: NEW_FILE,
        },
      }),
    );
  };

  const run = async (outcome: PortOutcome) => {
    const ports: PortPatchArgs[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true,
    );
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      () => true,
    );
    try {
      const result = await runFixPatchedDependencies({
        root,
        port: async (args) => {
          ports.push(args);
          return outcome;
        },
        refresh,
      });
      return {
        result,
        ports,
        stderr: stderr.mock.calls.map(([text]) => String(text)).join(""),
      };
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  };

  test("a patch move checks both directions of a patched peer pair before writing", async () => {
    for (const pair of [
      { peers: { other: "^2.1.0" } },
      { reversePeers: { [NAME]: "1.0.3" } },
    ]) {
      const lock = lockfile({
        version: "1.0.4",
        patches: { "other@2.0.0": "patches/other@2.0.0.patch" },
        ...pair,
      });
      await Bun.write(path.join(root, "bun.lock"), lock);
      const { result, ports, stderr } = await run({
        status: "ported",
        patchText: PORTED_PATCH,
      });
      expect(ports).toEqual([]);
      expect(result).toEqual({ exitCode: 1, changedPatchFiles: [] });
      expect(stderr).toContain("Update the pair together");
      expect(await read("package.json")).toBe(MANIFEST);
      expect(await read("bun.lock")).toBe(lock);
      expect(await read(OLD_FILE)).toBe(OLD_PATCH);
    }
  });

  test("moves the key and the patch when bun carries it to the bumped version", async () => {
    await Bun.write(path.join(root, "bun.lock"), BUMPED_LOCK);

    const { result, ports } = await run({
      status: "ported",
      patchText: PORTED_PATCH,
    });

    const rekey: PatchRekey = {
      name: NAME,
      from: "1.0.3",
      to: "1.0.4",
      fromFile: OLD_FILE,
      toFile: NEW_FILE,
    };
    expect(
      ports.map(({ rekey: port, patchText }) => [port, patchText]),
    ).toEqual([[rekey, OLD_PATCH]]);
    expect(result).toEqual({
      exitCode: 0,
      changedPatchFiles: [OLD_FILE, NEW_FILE],
    });
    expect(await read("package.json")).toBe(
      applyPatchRekeys(MANIFEST, [rekey]),
    );
    expect(await read(NEW_FILE)).toBe(PORTED_PATCH);
    expect(existsSync(path.join(root, OLD_FILE))).toBe(false);
    expect(await read("patches/other@2.0.0.patch")).toBe("other\n");
  });

  test("fails with the versions and the bun patch commands when the patch does not apply", async () => {
    await Bun.write(path.join(root, "bun.lock"), BUMPED_LOCK);

    const { result, stderr } = await run({
      status: "failed",
      detail: "bun cannot apply the patch: error: failed to apply patchfile",
    });

    expect(result).toEqual({ exitCode: 1, changedPatchFiles: [] });
    expect(stderr).toContain(
      `${NAME}: ${OLD_FILE} does not carry over from 1.0.3 to 1.0.4: bun cannot apply the patch`,
    );
    expect(stderr).toContain(`  bun patch ${NAME}@1.0.4\n`);
    expect(stderr).toContain(`  bun patch --commit 'node_modules/${NAME}'\n`);
    expect(stderr).toContain("Nothing was written.");
    expect(await read("package.json")).toBe(MANIFEST);
    expect(await read("bun.lock")).toBe(BUMPED_LOCK);
    expect(await read(OLD_FILE)).toBe(OLD_PATCH);
    expect(existsSync(path.join(root, NEW_FILE))).toBe(false);
  });

  test("leaves a patch whose version did not change untouched", async () => {
    await Bun.write(path.join(root, "bun.lock"), UNCHANGED_LOCK);

    const { result, ports } = await run({
      status: "ported",
      patchText: PORTED_PATCH,
    });

    expect(ports).toEqual([]);
    expect(result).toEqual({ exitCode: 0, changedPatchFiles: [] });
    expect(await read("package.json")).toBe(MANIFEST);
    expect(await read("bun.lock")).toBe(UNCHANGED_LOCK);
    expect(await read(OLD_FILE)).toBe(OLD_PATCH);
  });

  test("refuses a bumped version whose patch file would land outside patches/", async () => {
    const escaping = lockfile({
      version: "1.0.4/../../escape",
      patches: { "other@2.0.0": "patches/other@2.0.0.patch" },
    });
    await Bun.write(path.join(root, "bun.lock"), escaping);

    const { result, ports, stderr } = await run({
      status: "ported",
      patchText: PORTED_PATCH,
    });

    expect(ports).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(stderr).toContain("not a regular file path directly under patches/");
    expect(await read("package.json")).toBe(MANIFEST);
    expect(existsSync(path.join(root, "escape.patch"))).toBe(false);
  });

  test("refuses a patches directory that is a symlink", async () => {
    await rename(path.join(root, "patches"), path.join(root, "elsewhere"));
    await symlink("elsewhere", path.join(root, "patches"));
    await Bun.write(path.join(root, "bun.lock"), BUMPED_LOCK);

    const { result, ports } = await run({
      status: "ported",
      patchText: PORTED_PATCH,
    });

    expect(ports).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(await read("package.json")).toBe(MANIFEST);
  });

  test("refuses a manifest entry that points outside patches/", async () => {
    const outside = MANIFEST.replace(`"${OLD_FILE}"`, '"package.json"');
    await Bun.write(path.join(root, "package.json"), outside);
    await Bun.write(path.join(root, "bun.lock"), BUMPED_LOCK);

    const { result, ports, stderr } = await run({
      status: "ported",
      patchText: PORTED_PATCH,
    });

    expect(ports).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(stderr).toContain("not a regular file directly under patches/");
    expect(await read("package.json")).toBe(outside);
  });
});

describe("chunkRenames", () => {
  test("pairs chunks that changed only their hash, per directory, stem and extension", () => {
    expect(
      chunkRenames(
        [
          "dist/authorize-DXnMh0ha.mjs",
          "dist/oauth-DVZXNLyX.d.mts",
          "dist/oauth-QLcVy20t.d.mts",
          "dist/resource-challenge-Bln17mt0.mjs",
          "dist/client.mjs",
        ],
        [
          "dist/authorize-BNRNu0Vn.mjs",
          "dist/oauth-DVZXNLyX.d.mts",
          "dist/oauth-Dn7W0le-.d.mts",
          "dist/resource-challenge-C6hgNsuG.mjs",
          "dist/client.mjs",
        ],
      ),
    ).toEqual(
      new Map([
        ["authorize-DXnMh0ha", "authorize-BNRNu0Vn"],
        ["oauth-QLcVy20t", "oauth-Dn7W0le-"],
        ["resource-challenge-Bln17mt0", "resource-challenge-C6hgNsuG"],
      ]),
    );
  });

  test("leaves a chunk alone when the pairing is not unique", () => {
    expect(
      chunkRenames(
        ["dist/chunk-AAAAAAAA.mjs", "dist/chunk-BBBBBBBB.mjs"],
        ["dist/chunk-CCCCCCCC.mjs"],
      ),
    ).toEqual(new Map());
    expect(
      chunkRenames(
        ["dist/chunk-AAAAAAAA.mjs", "lib/chunk-AAAAAAAA.mjs"],
        ["dist/chunk-CCCCCCCC.mjs", "lib/chunk-DDDDDDDD.mjs"],
      ),
    ).toEqual(new Map());
  });

  test("renames in one pass, so a swap does not chain", () => {
    expect(
      renameChunks(
        "a-AAAAAAAA b-BBBBBBBB",
        new Map([
          ["a-AAAAAAAA", "a-BBBBBBBB"],
          ["b-BBBBBBBB", "b-AAAAAAAA"],
        ]),
      ),
    ).toBe("a-BBBBBBBB b-AAAAAAAA");
  });
});

// bun itself installs and patches local tarballs here: the same steps as the
// registry path, without the network.
describe("portPatchWithBun", () => {
  let fixtures = "";

  const pack = async (version: string, files: Record<string, string>) => {
    const source = path.join(fixtures, `src-${version}`);
    await Bun.write(
      path.join(source, "package.json"),
      JSON.stringify({ name: "@fixture/chunked", version }),
    );
    for (const [file, text] of Object.entries(files)) {
      await Bun.write(path.join(source, file), text);
    }
    const packed = Bun.spawnSync(
      ["bun", "pm", "pack", "--quiet", "--destination", fixtures],
      { cwd: source, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(packed.exitCode).toBe(0);
  };

  const tarball = (version: string) =>
    path.join(fixtures, `fixture-chunked-${version}.tgz`);

  const source: PackageSource = {
    specifier: (_name, version) => `file:${tarball(version)}`,
    patchKey: (name, version) => `${name}@${tarball(version)}`,
  };

  const rekey: PatchRekey = {
    name: "@fixture/chunked",
    from: "1.0.0",
    to: "1.0.1",
    fromFile: patchFileFor("@fixture/chunked", "1.0.0"),
    toFile: patchFileFor("@fixture/chunked", "1.0.1"),
  };

  // A patch bun wrote for 1.0.0: its chunk and the chunk it imports carry the
  // old hashes.
  const OLD_VERSION_PATCH = `diff --git a/dist/index-AbCdEf12.mjs b/dist/index-AbCdEf12.mjs
index 8b770e6..e83fa08 100644
--- a/dist/index-AbCdEf12.mjs
+++ b/dist/index-AbCdEf12.mjs
@@ -1,3 +1,3 @@
 import "./chunk-AAAAAAAA.mjs";
 export const a = 1;
-export const b = 2;
+export const b = 3;
`;

  beforeEach(async () => {
    fixtures = await mkdtemp(path.join(tmpdir(), "patch-port-fixture-"));
    await pack("1.0.0", {
      "dist/index-AbCdEf12.mjs":
        'import "./chunk-AAAAAAAA.mjs";\nexport const a = 1;\nexport const b = 2;\n',
      "dist/chunk-AAAAAAAA.mjs": "export {};\n",
    });
  });

  afterEach(async () => {
    await rm(fixtures, { force: true, recursive: true });
  });

  test("regenerates a patch whose chunks were renamed and whose lines moved", async () => {
    await pack("1.0.1", {
      "dist/index-Zy_9-xw0.mjs":
        '// banner\nimport "./chunk-BBBBBBBB.mjs";\nexport const a = 1;\nexport const b = 2;\n',
      "dist/chunk-BBBBBBBB.mjs": "export {};\n",
    });

    const outcome = await portPatchWithBun({
      rekey,
      patchText: OLD_VERSION_PATCH,
      source,
    });

    expect(outcome).toMatchObject({ status: "ported" });
    const text = outcome.status === "ported" ? outcome.patchText : "";
    expect(text).toContain("diff --git a/dist/index-Zy_9-xw0.mjs");
    expect(text).toContain(' import "./chunk-BBBBBBBB.mjs";');
    expect(text).toContain("-export const b = 2;\n+export const b = 3;");
    expect(text).not.toContain("AbCdEf12");
  });

  test("fails when bun cannot apply the patch to the new version", async () => {
    await pack("1.0.1", {
      "dist/index-Zy_9-xw0.mjs":
        'import "./chunk-BBBBBBBB.mjs";\nexport const a = 1;\nexport const c = 2;\n',
      "dist/chunk-BBBBBBBB.mjs": "export {};\n",
    });

    const outcome = await portPatchWithBun({
      rekey,
      patchText: OLD_VERSION_PATCH,
      source,
    });

    expect(outcome.status).toBe("failed");
    expect(outcome.status === "failed" ? outcome.detail : "").toStartWith(
      "bun cannot apply the patch:",
    );
  });
});
