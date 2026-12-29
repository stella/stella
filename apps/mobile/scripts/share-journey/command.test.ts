import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { FLOWS, maestroFlow, runCommand } from "./command";

/** Maestro's own start and the steps between the waits. */
const START_ALLOWANCE_MS = 120_000;

/** Every wait a flow file allows, the files it runs included. */
const waitsIn = (file: string): number => {
  const count = (node: unknown, key?: string): number => {
    if (key === "timeout" && typeof node === "number") {
      return node;
    }
    if (typeof node === "string") {
      return key === "runFlow" || key === "file" ? waitsIn(node) : 0;
    }
    if (typeof node !== "object" || node === null) {
      return 0;
    }
    let total = 0;
    for (const [name, value] of Object.entries(node)) {
      total += count(value, name);
    }
    return total;
  };
  return count(Bun.YAML.parse(readFileSync(path.join(FLOWS, file), "utf-8")));
};

describe("a command of the share journey", () => {
  test("names the limit that ended it", async () => {
    const cmd = [process.execPath, "-e", "setInterval(() => {}, 1000)"];
    const ran = await runCommand({ cmd, limitMs: 100 });
    expect(ran.isErr() && ran.error.message).toBe(
      `Ended by its limit of 0.1 s: ${cmd.join(" ")}`,
    );
  });

  test("names its status when it failed by itself", async () => {
    const cmd = [process.execPath, "-e", "process.exit(3)"];
    const ran = await runCommand({ cmd });
    expect(ran.isErr() && ran.error.message).toBe(
      `Failed with 3: ${cmd.join(" ")}`,
    );
  });

  test.each(["sign-in", "fresh", "send", "share", "restored"] as const)(
    "gives the flow %s longer than all its waits and Maestro's start",
    (name) => {
      const { limitMs } = maestroFlow({ name, udid: "device", values: {} });
      expect(limitMs).toBeGreaterThan(
        waitsIn(`${name}.yaml`) + START_ALLOWANCE_MS,
      );
    },
  );

  test("the waits of a flow are found, also in the files it runs", () => {
    expect(waitsIn("fresh.yaml")).toBeGreaterThan(waitsIn("known-start.yaml"));
  });
});
