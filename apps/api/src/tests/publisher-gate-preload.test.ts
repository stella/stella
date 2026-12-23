import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { createPublisherSlot } from "@stll/case-law-ingestion-core/publisher-policy";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createNalusFetch } from "@/api/handlers/case-law/ingestion/adapters/cz-us-throttle";
import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";

const HOOK = Bun.resolveSync(
  "@stll/case-law-ingestion-core/publisher-request-gate-hook",
  import.meta.dir,
);
const PRELOAD = path.join(import.meta.dirname, "publisher-gate-preload.ts");

const FILE_HEADER = `import { beforeAll, expect, test } from "bun:test";
import { getPublisherRequestGate, registerPublisherRequestGate } from ${JSON.stringify(HOOK)};
const reserves = () => getPublisherRequestGate().publisherGateReserves();
const pacing = { createPublisherRequestSlot() {}, openPublisherConnection() {}, publisherGateReserves: () => true };
`;

const STARTS_UNPACED = `const atLoad = reserves();
let inHook;
beforeAll(() => { inHook = reserves(); });
test("starts unpaced", () => { expect([atLoad, inHook, reserves()]).toEqual([false, false, false]); });
`;

/** Run in this order in one process; each registering file precedes a reader. */
const FILES = {
  "a-registers-at-top.test.ts": `registerPublisherRequestGate(pacing);
beforeAll(() => { expect(reserves()).toBe(true); });
test("keeps its gate", () => { expect(reserves()).toBe(true); });
test("keeps it for later tests", () => { expect(reserves()).toBe(true); });
`,
  "b-registers-nothing.test.ts": STARTS_UNPACED,
  "c-registers-in-a-hook.test.ts": `beforeAll(() => { registerPublisherRequestGate(pacing); });
test("keeps its gate", () => { expect(reserves()).toBe(true); });
test("keeps it for later tests", () => { expect(reserves()).toBe(true); });
`,
  "d-registers-nothing.test.ts": STARTS_UNPACED,
  "e-registers-the-same-gate-again.test.ts": `const gate = registerPublisherRequestGate(pacing);
test("holds its own registration", () => {
  expect(getPublisherRequestGate()).toBe(gate);
  expect(registerPublisherRequestGate(pacing)).toBe(gate);
});
`,
};

test("a test file starts unpaced, whatever ran before it in the process", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "publisher-gate-files-"));
  try {
    const files = Object.entries(FILES).map(([name, body]) => {
      const file = path.join(directory, name);
      writeFileSync(file, `${FILE_HEADER}${body}`);
      return file;
    });
    const run = Bun.spawnSync({
      cmd: [process.execPath, "test", "--preload", PRELOAD, ...files],
      cwd: directory,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const output = run.stderr.toString();
    expect(run.exitCode, output).toBe(0);
    expect(output).toContain("7 pass");
    expect(output).toContain(`across ${files.length} files`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const DEPENDENCIES = {
  redis: () => ({ send: () => 0 }),
  sleep: async () => {
    await Promise.resolve();
  },
};

test("dependencies the gate in force would ignore are refused", async () => {
  const instruction = "Call registerSharedPublisherGate()";
  expect(() => createPublisherSlot(ADAPTER_KEYS.CZ_US, DEPENDENCIES)).toThrow(
    instruction,
  );
  expect(
    await rejectionOf(
      createNalusFetch(DEPENDENCIES)(
        "https://nalus.usoud.cz/Search/GetText.aspx?sz=1",
        { fetchStage: "listing" },
      ),
    ),
  ).toHaveProperty("message", expect.stringContaining(instruction));
  expect(
    await rejectionOf(
      getPublisherRequestGate().openPublisherConnection(
        "ris-bka",
        undefined,
        DEPENDENCIES,
      ),
    ),
  ).toHaveProperty("message", expect.stringContaining(instruction));
  expect(
    await rejectionOf(
      withPublisherGateFixture(DEPENDENCIES, async () => {
        await Promise.resolve();
      }),
    ),
  ).toHaveProperty("message", expect.stringContaining(instruction));

  registerSharedPublisherGate();
  await createPublisherSlot(ADAPTER_KEYS.CZ_US, DEPENDENCIES)();
  expect(
    await withPublisherGateFixture(
      DEPENDENCIES,
      async () => await Promise.resolve("ran"),
    ),
  ).toBe("ran");
});
