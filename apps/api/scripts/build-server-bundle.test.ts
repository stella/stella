import { describe, expect, test } from "bun:test";
import path from "node:path";

import { BUNDLED_CONSUMERS } from "../../../scripts/bundled-consumers";
import { serverBundleArgv } from "./build-server-bundle";

const dockerfile = await Bun.file(
  path.join(import.meta.dir, "../Dockerfile"),
).text();

describe("server bundle build", () => {
  test("runs the image's registered server build with only its output location replaced", () => {
    const registered = BUNDLED_CONSUMERS.filter(
      ({ file, command }) =>
        file === "apps/api/Dockerfile" &&
        command.includes("apps/api/src/server.ts"),
    ).map(({ command }) => command);
    expect(registered).toHaveLength(1);
    expect(serverBundleArgv(dockerfile, "/tmp/served-bundle")).toEqual(
      (registered[0] ?? "")
        .replace("/app/bundles/server.aot", "/tmp/served-bundle/server.aot")
        .split(" "),
    );
  });

  test("refuses a Dockerfile without exactly one server build", () => {
    const withoutServer = dockerfile.replaceAll(
      "apps/api/src/server.ts",
      "apps/api/src/other.ts",
    );
    expect(() => serverBundleArgv(withoutServer, "/tmp/x")).toThrow(
      "exactly one server bundle build",
    );
  });

  test("refuses a server build whose image output location moved", () => {
    const moved = dockerfile.replace(
      "--outfile /app/bundles/server.aot",
      "--outfile /srv/bundles/server.aot",
    );
    expect(moved).not.toBe(dockerfile);
    expect(() => serverBundleArgv(moved, "/tmp/x")).toThrow(
      "--outfile /app/bundles/server.aot exactly once",
    );
  });

  test("refuses a server build a shell would reinterpret", () => {
    const quoted = dockerfile.replace(
      "apps/api/src/server.ts",
      '"apps/api/src/server.ts"',
    );
    expect(quoted).not.toBe(dockerfile);
    expect(() => serverBundleArgv(quoted, "/tmp/x")).toThrow(
      "no longer plain flags",
    );
  });
});

/** Values of each `--external` flag in a registered bundle command. */
const externalsOf = (command: string): string[] =>
  [...command.matchAll(/--external (\S+)/gu)].flatMap(([, name]) => name ?? []);

describe("uncompiled server bundles", () => {
  const registered = BUNDLED_CONSUMERS.filter(
    ({ command }) =>
      command.endsWith("src/server.ts") && !command.includes("--compile"),
  );

  test("are registered", () => {
    expect(registered.length).toBeGreaterThan(0);
  });

  test.each(registered)(
    "$file resolves the agent engine with its externals",
    async ({ command }) => {
      const flags = externalsOf(command).flatMap((name) => [
        "--external",
        name,
      ]);
      const build = Bun.spawn(
        [
          process.execPath,
          "build",
          "--target=bun",
          ...flags,
          "packages/agent-engine/src/index.ts",
        ],
        {
          cwd: path.resolve(import.meta.dir, "../../.."),
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(build.stderr).text(),
        build.exited,
      ]);
      expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
    },
  );
});
