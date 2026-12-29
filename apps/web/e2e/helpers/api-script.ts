import { panic } from "better-result";
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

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

/** Keep the same temporary directory identity through enrollment and return. */
export const startDirectory = (options: {
  issuer: string;
  email: string;
  acsUrl: string;
  timeoutMs: number;
}) => {
  const child = spawn(
    "bun",
    [
      "src/tests/helpers/company-journey-provider.ts",
      options.issuer,
      options.email,
      options.acsUrl,
    ],
    {
      cwd: API_ROOT,
      env: { ...process.env, NODE_ENV: "development", STELLA_LOCAL_DEV: "1" },
      stdio: ["pipe", "pipe", "inherit"],
      timeout: options.timeoutMs,
    },
  );
  child.on("error", (error) => {
    child.stdout.destroy(error);
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const next = async () => {
    const line = await lines.next();
    if (line.done) {
      panic("Directory closed before answering");
    }
    return line.value;
  };
  return {
    certificate: next,
    answer: async (url: URL) => {
      child.stdin.write(`${url.href}\n`);
      return await next();
    },
    [Symbol.dispose]: () => {
      child.kill();
    },
  };
};
