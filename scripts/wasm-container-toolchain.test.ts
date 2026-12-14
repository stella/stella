import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

const read = (relative: string): string =>
  readFileSync(path.join(repositoryRoot, relative), "utf-8");

const containerScripts = Array.from(
  new Bun.Glob("packages/*/scripts/build-wasm-container.sh").scanSync({
    cwd: repositoryRoot,
  }),
).toSorted();

const imageTag = (script: string, name: string): string => {
  const match = new RegExp(
    `^readonly ${name}="docker\\.io/[^:"]+:([^@"]+)@sha256:[0-9a-f]{64}"$`,
    "mu",
  ).exec(script);
  if (match?.[1] === undefined) {
    throw new Error(`${name} is not a digest-pinned image`);
  }
  return match[1];
};

const bunVersion = (): string => {
  const manifest: unknown = JSON.parse(read("package.json"));
  const packageManager =
    typeof manifest === "object" &&
    manifest !== null &&
    "packageManager" in manifest
      ? manifest.packageManager
      : undefined;
  if (
    typeof packageManager !== "string" ||
    !packageManager.startsWith("bun@")
  ) {
    throw new Error("package.json packageManager must pin bun@<version>");
  }
  return packageManager.slice("bun@".length);
};

describe("WebAssembly container builds", () => {
  test("every package with a container build is checked", () => {
    expect(containerScripts.length).toBeGreaterThanOrEqual(4);
  });

  test.each(containerScripts)(
    "%s pins the repository's Bun and Rust toolchains",
    (relative) => {
      const script = read(relative);
      expect(imageTag(script, "BUN_IMAGE")).toBe(`${bunVersion()}-slim`);
      const channel = /^channel = "([^"]+)"$/mu.exec(
        read(
          path.join(
            path.dirname(path.dirname(relative)),
            "rust-toolchain.toml",
          ),
        ),
      )?.[1];
      if (channel === undefined) {
        throw new Error(`${relative} has no rust-toolchain.toml channel`);
      }
      expect(imageTag(script, "RUST_IMAGE")).toBe(`${channel}-bookworm`);
    },
  );
});
