import { execFile } from "node:child_process";
import path from "node:path";

const API_ROOT = path.resolve(import.meta.dirname, "../../../api");

/** Runs a program of `apps/api/scripts` and returns what it printed. */
export const runApiScript = async (
  script: string,
  args: readonly string[],
  { timeoutMs }: { timeoutMs: number },
): Promise<string> =>
  await new Promise((resolve, reject) => {
    execFile(
      "bun",
      [`scripts/${script}`, ...args],
      {
        cwd: API_ROOT,
        // These programs run only with local development access open.
        env: { ...process.env, NODE_ENV: "development", STELLA_LOCAL_DEV: "1" },
        timeout: timeoutMs,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${script} failed: ${stderr}`, { cause: error }));
          return;
        }
        resolve(stdout);
      },
    );
  });
