import { expect, test } from "bun:test";

const MODULE = new URL("fail-run-at-exit.ts", import.meta.url).href;

test("a run whose refusal was swallowed fails with it, however the script ends", async () => {
  for (const [ending, expected] of [
    ["", 1],
    ["process.exit(0);", 1],
    ["process.exit(3);", 3],
  ] as const) {
    const run = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { failRunAtExit } from ${JSON.stringify(MODULE)};
         failRunAtExit(new TypeError("the read was held"));
         ${ending}`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    // db-await-in-loop: no database, each ending is one process
    const [code, stderr] = await Promise.all([
      run.exited,
      new Response(run.stderr).text(),
    ]);
    expect({ ending, code }).toEqual({ ending, code: expected });
    expect(stderr).toContain("the read was held");
  }
});
