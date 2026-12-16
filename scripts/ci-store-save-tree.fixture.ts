import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createSaveProgress, runCacheSave } from "./ci-store-save.ts";

const STALL_MS = 1000;

const killCompressor = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    )) {
      throw error;
    }
  }
};

const directory = mkdtempSync(path.join(tmpdir(), "cache-save-tree-"));
const entry = path.join(directory, "worker.cjs");
const compressor = `
    const server = require('node:net').createServer();
    server.listen(0, '127.0.0.1', () => console.log('compressor-ready ' + process.pid));
  `;
// The compressor keeps the supervisor's output pipe open if the supervisor
// kills only its immediate child. It has no dependency on that child's stdin.
writeFileSync(
  entry,
  `
    const {spawn} = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(compressor)}], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  `,
);
const ready = Promise.withResolvers<number>();
const deadline = AbortSignal.timeout(4500);
const deadlineReached = Promise.withResolvers<never>();
const expire = () => deadlineReached.reject(deadline.reason);
deadline.addEventListener("abort", expire, { once: true });
let now = 0;
let poll: () => void = () => undefined;
let compressorPid: number | undefined;
let output = "";
const worker = { closed: false };
const run = runCacheSave({
  entry,
  directory,
  env: process.env,
  progress: createSaveProgress(now),
  executable: process.execPath,
  stallMs: STALL_MS,
  now: () => now,
  scheduleInterval: (callback) => {
    poll = callback;
    return () => {
      poll = () => undefined;
    };
  },
  reportOutput: (chunk) => {
    output += chunk.toString();
    const pid = /compressor-ready (\d+)\n/u.exec(output)?.[1];
    if (pid !== undefined && compressorPid === undefined) {
      compressorPid = Number(pid);
      ready.resolve(compressorPid);
    }
  },
}).then((result) => {
  worker.closed = true;
  return result;
});
try {
  assert.equal(
    typeof (await Promise.race([ready.promise, run, deadlineReached.promise])),
    "number",
  );
  now = STALL_MS;
  poll();
  assert.equal(await Promise.race([run, deadlineReached.promise]), "stalled");
} finally {
  deadline.removeEventListener("abort", expire);
  if (!worker.closed) {
    now = STALL_MS;
    poll();
    if (compressorPid !== undefined) {
      killCompressor(compressorPid);
    }
  }
  rmSync(directory, { recursive: true, force: true });
}
