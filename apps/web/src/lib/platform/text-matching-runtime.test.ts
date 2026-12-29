import { expect, test } from "bun:test";
import path from "node:path";

const WEB_ROOT = path.resolve(import.meta.dirname, "../../..");

// A subprocess, because the browser export conditions and the missing global
// must both be in place before either module graph is evaluated.
const PROBE = `
  Reflect.deleteProperty(globalThis, "WebAssembly");
  const outline = await import("@/components/legal-reader/outline-jump-field.logic");
  const terms = await import("@/components/ai-suggestions/review-key-terms");
  const items = [{ id: "a", label: "§ 1", level: 0, title: "Čapek" }];
  console.log(JSON.stringify({
    outline: outline.rankOutlineMatches(items, "capek", "plain").matches.length,
    phrase: terms.phraseRanges("Ten\\nDAYS after", "ten days"),
  }));
`;

test("outline and phrase matching run without WebAssembly", async () => {
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "-e", PROBE],
    { cwd: WEB_ROOT, stderr: "pipe", stdout: "pipe", timeout: 30_000 },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({
    outline: 1,
    phrase: [{ end: 8, kind: "delta", start: 0 }],
  });
});
