import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createDeterministicZip } from "./zip";

const productionManifest = {
  manifest_version: 3,
  minimum_chrome_version: "128",
  version: "1.2.3",
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'self'",
  },
  permissions: [
    "activeTab",
    "alarms",
    "declarativeNetRequest",
    "offscreen",
    "scripting",
    "storage",
  ],
  optional_host_permissions: ["https://*/*"],
  optional_permissions: ["downloads", "nativeMessaging", "webNavigation"],
  content_scripts: [
    { matches: ["https://app.stll.app/*", "https://my.stll.app/*"] },
  ],
};

test("store manifests require the release version, production origins, and clean bundles", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-manifest-"));
  const manifestPath = path.join(directory, "manifest.json");
  const benignBundlePath = path.join(directory, "background.js");
  type CheckManifestOptions = {
    origins?: string;
    releaseVersion?: string;
  };
  const check = async (
    manifest: typeof productionManifest,
    {
      origins = "",
      releaseVersion = productionManifest.version,
    }: CheckManifestOptions = {},
  ) => {
    await Bun.write(manifestPath, JSON.stringify(manifest));
    return Bun.spawnSync(
      [
        process.execPath,
        path.join(import.meta.dirname, "assert-manifest.ts"),
        "production",
        releaseVersion,
        manifestPath,
      ],
      { env: { ...process.env, STELLA_EXTENSION_ORIGINS: origins } },
    );
  };
  try {
    // An empty directory with no built .js bundles must fail.
    const emptyDir = await check(productionManifest);
    expect(emptyDir.exitCode).not.toBe(0);
    expect(emptyDir.stderr.toString()).toContain("No built .js bundles found");

    // Benign bundle including property .eval() and plain "sourceMappingURL"
    // text (not a real source-map comment) passes.
    await Bun.write(
      benignBundlePath,
      'const obj = { eval: (x) => x }; obj.eval("ok"); const label = "sourceMappingURL";\n',
    );
    expect((await check(productionManifest)).exitCode).toBe(0);

    const mismatch = await check({ ...productionManifest, version: "0.0.0" });
    expect(mismatch.exitCode).not.toBe(0);
    expect(mismatch.stderr.toString()).toContain(
      "must equal the release version",
    );
    const selfHosted = await check(
      {
        ...productionManifest,
        content_scripts: [{ matches: ["https://other.example/*"] }],
      },
      { origins: "https://other.example" },
    );
    expect(selfHosted.exitCode).not.toBe(0);
    expect(selfHosted.stderr.toString()).toContain(
      "exactly the production origins",
    );
    for (const releaseVersion of ["1.2.3-rc.1", "1.2.3-beta.0"]) {
      const prerelease = await check(
        { ...productionManifest, version: releaseVersion },
        { releaseVersion },
      );
      expect(prerelease.exitCode).not.toBe(0);
      expect(prerelease.stderr.toString()).toContain(
        "Store releases require a stable production version",
      );
    }
    for (const origin of [
      "https://staging.stll.app/*",
      "http://localhost/*",
      "https://other.example/*",
    ]) {
      const escaped = await check({
        ...productionManifest,
        content_scripts: [
          {
            matches: [
              ...productionManifest.content_scripts.flatMap(
                ({ matches }) => matches,
              ),
              origin,
            ],
          },
        ],
      });
      expect(escaped.exitCode).not.toBe(0);
      expect(escaped.stderr.toString()).toContain("origin list");
    }
    const processEnv = ["process", "env"].join(".");
    for (const { label, snippet } of [
      {
        label: "process.env",
        snippet: `const x = ${processEnv}.STELLA_EXTENSION_ORIGINS;`,
      },
      { label: "eval(", snippet: 'eval("1+1");' },
      { label: "new Function", snippet: 'new Function("return 1");' },
      {
        label: "sourceMappingURL",
        snippet: "//# sourceMappingURL=bundle.js.map",
      },
      {
        label: "sourceMappingURL",
        snippet: "/*# sourceMappingURL=bundle.js.map */",
      },
    ]) {
      const bundlePath = path.join(directory, "bundle.js");
      await Bun.write(bundlePath, snippet);
      const forbidden = await check(productionManifest);
      await rm(bundlePath, { force: true });
      expect(forbidden.exitCode, label).not.toBe(0);
      expect(forbidden.stderr.toString()).toContain(label);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release-zip.sh unpacks the ZIP into an isolated temp dir and rejects a forbidden bundle", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "extension-release-zip-"));
  const runnerTemp = path.join(workDir, "runner-temp");
  const fakeBin = path.join(workDir, "bin");
  const zipSource = path.join(workDir, "zip-src");
  const fakeRepo = path.join(workDir, "repo");
  const releaseZipScript = path.join(import.meta.dirname, "release-zip.sh");
  const assertManifestScript = path.join(
    import.meta.dirname,
    "assert-manifest.ts",
  );
  const version = productionManifest.version;
  const outputZip = path.join(
    fakeRepo,
    `apps/extension/.output/stella-extension-chrome-${version}.zip`,
  );

  try {
    await mkdir(runnerTemp, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await mkdir(path.join(fakeRepo, "scripts"), { recursive: true });
    await mkdir(path.join(fakeRepo, "apps/extension/.output"), {
      recursive: true,
    });
    await mkdir(path.join(fakeRepo, "apps/extension/scripts"), {
      recursive: true,
    });

    // Unrelated JS file in RUNNER_TEMP must never cause a false positive.
    await Bun.write(path.join(runnerTemp, "unrelated.js"), 'eval("1+1");\n');
    await Bun.write(
      path.join(fakeRepo, "scripts/retry.sh"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    await chmod(path.join(fakeRepo, "scripts/retry.sh"), 0o755);

    // Stub `bun` skips `zip` (the test writes the ZIP directly) and forwards
    // `assert-manifest.ts` to the real Bun binary and real script.
    const fakeBunPath = path.join(fakeBin, "bun");
    await Bun.write(
      fakeBunPath,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'if [[ "$1" == "--filter" ]]; then exit 0; fi',
        'if [[ "$1" == "apps/extension/scripts/assert-manifest.ts" ]]; then',
        `  shift; exec "${process.execPath}" "${assertManifestScript}" "$@"`,
        "fi",
        'echo "unexpected bun invocation: $*" >&2; exit 2',
        "",
      ].join("\n"),
    );
    await chmod(fakeBunPath, 0o755);

    const runReleaseZip = async (bundleJs: string) => {
      await rm(zipSource, { force: true, recursive: true });
      await mkdir(zipSource, { recursive: true });
      await Bun.write(
        path.join(zipSource, "manifest.json"),
        JSON.stringify(productionManifest),
      );
      await Bun.write(path.join(zipSource, "background.js"), bundleJs);
      await Bun.write(outputZip, await createDeterministicZip(zipSource));
      return Bun.spawnSync(["bash", releaseZipScript], {
        cwd: fakeRepo,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
          RUNNER_TEMP: runnerTemp,
          STELLA_EXTENSION_ORIGINS: "",
          VERSION: version,
        },
      });
    };

    const clean = await runReleaseZip("export const ok = 1;\n");
    expect(clean.exitCode, clean.stderr.toString()).toBe(0);
    // Unpacked temp dir must be cleaned up by trap.
    expect(await readdir(runnerTemp)).toEqual(["unrelated.js"]);

    const forbidden = await runReleaseZip(
      `const leak = ${["process", "env"].join(".")}.STELLA_EXTENSION_ORIGINS;\n`,
    );
    expect(forbidden.exitCode).not.toBe(0);
    expect(forbidden.stderr.toString()).toContain("process.env");
    expect(await readdir(runnerTemp)).toEqual(["unrelated.js"]);
  } finally {
    await rm(workDir, { force: true, recursive: true });
  }
});
