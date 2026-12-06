import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { writeChunks } from "./write-chunks";

const MODULE_PATH = fileURLToPath(new URL("write-chunks.ts", import.meta.url));

test("buffered output written before exit reaches a slow reader in full", async () => {
  const lineCount = 8192;
  const script = `
    import { writeChunks } from ${JSON.stringify(MODULE_PATH)};
    const line = new TextEncoder().encode("x".repeat(255) + "\\n");
    await writeChunks(process.stderr, Array.from({ length: ${lineCount} }, () => line));
    process.exit(1);
  `;
  // The reader starts only after a pause, so the pipe fills while the
  // writer is still running and anything it has not flushed is lost on exit.
  const child = Bun.spawn(
    [
      "sh",
      "-c",
      '"$0" -e "$1" 2>&1 >/dev/null | (sleep 0.5; wc -c)',
      process.execPath,
      script,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(Number(output.trim())).toBe(lineCount * 256);
});

test("no chunks resolves without writing", async () => {
  const written: unknown[] = [];
  const target = {
    write: (chunk: unknown) => {
      written.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  await writeChunks(target, []);
  expect(written).toEqual([]);
});
