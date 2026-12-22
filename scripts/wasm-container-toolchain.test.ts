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

/** The sed command a container script reads the Bun pin with. */
const bunPinExtraction = (script: string): string => {
  const match =
    /^pinned_bun_version="\$\(sed -n '([^']+)' "\$\{repo_dir\}\/package\.json"\)"$/mu.exec(
      script,
    );
  if (match?.[1] === undefined) {
    throw new Error("pinned_bun_version is not read with one sed command");
  }
  return match[1];
};

describe("WebAssembly container builds", () => {
  const builder = read("scripts/build-wasm-container.sh");

  test.each(containerScripts)(
    "%s uses the shared toolchain",
    async (relative) => {
      const pkg = path.basename(path.dirname(path.dirname(relative)));
      const mock = [
        "set -eu",
        "docker() {",
        '  case "$1" in',
        '    build) cat >&2; printf "sha256:%064d\\n" 0 ;;',
        '    run) printf "%s\\n" "$@" ;;',
        "    *) return 1 ;;",
        "  esac",
        "}",
        "export -f docker",
        'bash "$1"',
      ].join("\n");
      const result = Bun.spawn(["bash", "-c", mock, "test", relative], {
        cwd: repositoryRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [args, recipe, status] = await Promise.all([
        new Response(result.stdout).text(),
        new Response(result.stderr).text(),
        result.exited,
      ]);
      expect(status).toBe(0);
      expect(recipe).toContain(
        "COPY --from=bun /usr/local/bin/bun /opt/bun/bun",
      );
      expect(recipe).toContain("RUN rustup target add wasm32-unknown-unknown");
      expect(recipe).not.toContain(pkg);
      expect(args).toContain(`/stella/packages/${pkg}\n`);
      expect(args).toContain(`sha256:${"0".repeat(64)}\n`);
      const prefix = `stella-${pkg.replace(/-wasm$/u, "")}-wasm-rust-`;
      const lines = args.split("\n");
      const volumes = lines.filter(
        (_, index) => lines[index - 1] === "--volume",
      );
      expect(volumes).toHaveLength(3);
      expect(volumes[1]).toStartWith(prefix);
      expect(volumes[1]).toEndWith("-cargo:/cache/cargo");
      expect(volumes[2]).toStartWith(prefix);
      expect(volumes[2]).toEndWith("-target:/cache/target");
    },
  );

  test.each([
    [
      "between other properties",
      '{\n  "packageManager": "bun@9.8.7",\n  "x": 1\n}\n',
    ],
    [
      "as the last property",
      '{\n  "x": 1,\n  "packageManager": "bun@9.8.7"\n}\n',
    ],
    [
      "with other spacing",
      '{\n\t"packageManager" : "bun@9.8.7" ,\n\t"x": 1\n}\n',
    ],
  ])("the Bun pin is read %s", async (_position, manifest) => {
    const extraction = bunPinExtraction(builder);
    const sed = Bun.spawn(["sed", "-n", extraction], {
      stdin: new TextEncoder().encode(manifest),
      stdout: "pipe",
    });
    expect((await new Response(sed.stdout).text()).trim()).toBe("9.8.7");
    expect(await sed.exited).toBe(0);
  });

  test("every package with a container build is checked", () => {
    expect(containerScripts.length).toBeGreaterThanOrEqual(4);
  });

  test.each(containerScripts)(
    "%s pins the repository's Bun and Rust toolchains",
    (relative) => {
      const script = builder;
      expect(imageTag(script, "bun_image")).toBe(`${bunVersion()}-slim`);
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
      expect(imageTag(script, "rust_image")).toBe(`${channel}-bookworm`);
    },
  );
});
