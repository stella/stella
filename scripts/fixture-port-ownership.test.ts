import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, Visitor } from "oxc-parser";

import { repoRelativePath } from "../packages/portable-path/src/index";

const root = path.resolve(import.meta.dir, "..");

// A temporary listener cannot reserve a port for a different process. Look
// inside one block so a shutdown callback on a live server stays legitimate.
const releasesProbe = (file: string, source: string) => {
  const { program } = parseSync(file, source);
  let found = false;
  new Visitor({
    ArrayExpression({ elements }) {
      // Keep host allocation in Docker even when the probe is imported.
      if (
        !elements.some(
          (arg) => arg?.type === "Literal" && arg.value === "docker",
        )
      ) {
        return;
      }
      for (const [i, arg] of elements.entries()) {
        if (
          arg?.type !== "Literal" ||
          (arg.value !== "-p" && arg.value !== "--publish")
        ) {
          continue;
        }
        const binding = elements[i + 1];
        if (
          binding?.type === "TemplateLiteral" &&
          binding.quasis[0]?.value.raw === "127.0.0.1:"
        ) {
          found = true;
        }
      }
    },
    BlockStatement({ body }) {
      const probes = new Set<string>();
      for (const statement of body) {
        const text = source.slice(statement.start, statement.end);
        if (statement.type === "VariableDeclaration") {
          const read =
            /(?:\b(\w+)\s*\.\s*(?:port\b|address\s*\()|\{\s*port\b[^}]*\}\s*=\s*(\w+))/u.exec(
              text,
            );
          const receiver = read?.[1] ?? read?.[2];
          if (receiver) {
            probes.add(receiver);
          } else {
            probes.clear();
          }
          continue;
        }
        // A TCP address can be null or a Unix socket. Helpers commonly
        // reject those cases before closing the probe and returning its port.
        if (statement.type === "IfStatement") {
          continue;
        }
        const closed =
          /^(?:(?:await|void|return)\s+)?(\w+)\s*\.\s*(?:stop|close)\s*\(/u.exec(
            text,
          )?.[1];
        if (closed && probes.has(closed)) {
          found = true;
        }
        probes.clear();
      }
    },
  }).visit(program);
  return found;
};

test("detects ports released before handoff while allowing a live listener", () => {
  for (const snippet of [
    `spawn(["docker", "run", "-p", \`127.0.0.1:\${port}:5432\`]);`,
    "const port = String(listener.port); listener.stop(true); launch(port);",
    "const { port } = probe; await probe.stop(); return port;",
    "const addr = srv.address(); if (!addr) return; srv.close(() => resolve(addr.port));",
  ]) {
    expect(
      releasesProbe("probe.ts", `async function probe() { ${snippet} }`),
    ).toBe(true);
  }
  expect(
    releasesProbe(
      "docker.ts",
      'spawn(["docker", "run", "-p", "127.0.0.1::5432"]);',
    ),
  ).toBe(false);
  expect(
    releasesProbe(
      "live.ts",
      "function live() { const port = server.port; return { port, close: () => server.stop() }; }",
    ),
  ).toBe(false);
  expect(
    releasesProbe(
      "live.ts",
      "function live() { const port = server.port; use(port); server.close(); }",
    ),
  ).toBe(false);
  expect(
    releasesProbe(
      "live.ts",
      "async function live() { const port = server.port; const response = await fetch(url(port)); server.close(); }",
    ),
  ).toBe(false);
});

// Include standalone servers in hidden directories and source snapshots
// without Git metadata. Do not follow symlinks into installed packages.
const ignored = new Set([
  ".git",
  ".cache",
  ".venv",
  ".astro",
  ".output",
  ".tanstack",
  "target",
  "build",
  "out",
  "playwright-report",
  "test-results",
  ".turbo",
  ".next",
  "node_modules",
  "dist",
  "coverage",
]);
const sources = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && !ignored.has(entry.name)) {
      files.push(...sources(file));
    } else if (entry.isFile()) {
      files.push(repoRelativePath(root, file));
    }
  }
  return files;
};
const fixtures = sources(root)
  .filter(
    (file) =>
      /\.[cm]?[jt]sx?$/u.test(file) &&
      /(?:^|\/)(?:__)?(?:tests?|fixtures?|e2e|specs?|helpers)(?:__)?\/|[.-](?:test|spec|fixture)\.|\/(?:fake-|fixture-)/u.test(
        file,
      ),
  )
  .toSorted();

// Bound the number of source reads per check even as the repository grows.
const batchSize = 400;
for (let start = 0; start < fixtures.length; start += batchSize) {
  const files = fixtures.slice(start, start + batchSize);
  test(`fixture ports belong to their serving listener (offset ${String(start)})`, () => {
    const violations = files.filter((file) => {
      const source = readFileSync(path.join(root, file), "utf-8");
      return (
        /(?:\.(?:listen|serve)\s*\(|127\.0\.0\.1:)/u.test(source) &&
        /(?:\.(?:stop|close)\s*\(|\bdocker\b)/u.test(source) &&
        releasesProbe(file, source)
      );
    });
    expect(violations).toEqual([]);
  });
}
