import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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

test("store manifests require the release version and exactly production origins", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-manifest-"));
  const manifestPath = path.join(directory, "manifest.json");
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
    for (const { label, snippet } of [
      { label: "process.env", snippet: "const x = process.env.FOO;" },
      { label: "eval(", snippet: 'eval("1+1");' },
      { label: "new Function", snippet: 'new Function("return 1");' },
      {
        label: "sourceMappingURL",
        snippet: "//# sourceMappingURL=bundle.js.map",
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
