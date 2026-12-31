import { serialize } from "node:v8";

const payload = serialize({
  id: 1,
  op: "extractDocxText",
  docxBytes: new Uint8Array([1, 2, 3]),
});
const header = new Uint8Array(4);
new DataView(header.buffer).setUint32(0, payload.byteLength, false);

const proc = Bun.spawn(["bun", "dist/workers/docx-parser-worker.js"], {
  stdin: new Blob([header, payload]),
  stdout: "pipe",
  stderr: "pipe",
});
const output = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
const exitCode = await proc.exited;
if (exitCode !== 0 || output.byteLength < 8) {
  process.stderr.write(
    `ERROR: docx worker smoke failed (${String(exitCode)}, ${String(output.byteLength)})\n`,
  );
  process.exit(1);
}
