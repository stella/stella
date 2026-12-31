import { expect, test } from "bun:test";

const readFetchDelay = async (configured?: string) => {
  const { RECONCILIATION_FETCH_DELAY_MS: _ambient, ...env } = Bun.env;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { LEGAL_ATLAS_RUNNER_ENV } = await import(${JSON.stringify(`${import.meta.dir}/env.ts`)});
       process.stdout.write(String(LEGAL_ATLAS_RUNNER_ENV.reconciliationFetchDelayMs));`,
    ],
    {
      env:
        configured === undefined
          ? env
          : { ...env, RECONCILIATION_FETCH_DELAY_MS: configured },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const [printed, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return { printed, exitCode };
};

test("a retry waits a quarter of a second unless the deployment says otherwise", async () => {
  expect(await readFetchDelay()).toEqual({ printed: "250", exitCode: 0 });
  expect(await readFetchDelay("900")).toEqual({ printed: "900", exitCode: 0 });
});
