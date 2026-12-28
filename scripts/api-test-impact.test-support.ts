import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Runs `run` in a small repository whose API handler reaches a package. */
export const withRepository = (
  run: (root: string, write: (file: string, text: string) => void) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "api-impact-"));
  const write = (file: string, text: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  try {
    write(
      "turbo.json",
      JSON.stringify({
        tasks: { "@stll/api#test": { inputs: ["$TURBO_DEFAULT$"] } },
      }),
    );
    write("apps/api/package.json", JSON.stringify({ name: "@stll/api" }));
    write("apps/web/x.tsx", "export const x = true;");
    write("apps/landing/y.astro", "<main />");
    write("apps/api/src/tests/setup-env.ts", 'import "./preload-helper";');
    write("apps/api/src/tests/preload-helper.ts", "export const setup = true;");
    write(
      "apps/api/src/handler.ts",
      'export { value } from "@stll/example/feature";',
    );
    write("apps/api/src/handler.test.ts", 'import "./handler";');
    write("apps/api/src/unrelated.test.ts", "export const test = true;");
    write(
      "packages/example/package.json",
      JSON.stringify({
        name: "@stll/example",
        exports: { "./*": { import: "./src/*.ts" } },
      }),
    );
    write("packages/example/src/feature.ts", "export const value = true;");
    run(root, write);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
