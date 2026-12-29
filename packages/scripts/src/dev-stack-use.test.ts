import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { devStatePath } from "./dev-runtime";
import {
  addUnusedTime,
  countServedRequests,
  countStackUse,
  isKeptRunning,
  isStackUnused,
  readStackUse,
  recordCommandUse,
  resetStackUse,
  setKeepRunning,
  stackStopsUnused,
  UNUSED_LIMIT_MS,
  type UnusedTime,
  wasStoppedUnused,
  watchStackUse,
} from "./dev-stack-use";

const MAX_STEP_MS = 10_000;
const look = (
  previous: UnusedTime,
  use: string | null,
  elapsedMs = 5000,
): UnusedTime =>
  addUnusedTime({ elapsedMs, maxStepMs: MAX_STEP_MS, previous, use });

describe("unused time", () => {
  test("adds up while the use stays the same and starts again when it moves", () => {
    let time = look({ unusedMs: 0, use: null }, "1 1");
    expect(time).toEqual({ unusedMs: 0, use: "1 1" });
    time = look(look(time, "1 1"), "1 1");
    expect(time.unusedMs).toBe(10_000);
    expect(look(time, "2 1")).toEqual({ unusedMs: 0, use: "2 1" });
  });

  test("a computer that slept does not make a stack unused", () => {
    const time = look({ unusedMs: 5000, use: "1 1" }, "1 1", 9 * 60 * 60_000);
    expect(time.unusedMs).toBe(5000 + MAX_STEP_MS);
  });

  test("an unknown use adds nothing and never stops a stack", () => {
    const time = { unusedMs: UNUSED_LIMIT_MS, use: "1 1" };
    expect(look(time, null)).toEqual(time);
    expect(isStackUnused({ keepRunning: false, time, use: null })).toBe(false);
  });

  test("stops at the limit, unless the stack is kept running", () => {
    const time = { unusedMs: UNUSED_LIMIT_MS, use: "1 1" };
    expect(isStackUnused({ keepRunning: false, time, use: "1 1" })).toBe(true);
    expect(isStackUnused({ keepRunning: true, time, use: "1 1" })).toBe(false);
    expect(
      isStackUnused({
        keepRunning: false,
        time: { ...time, unusedMs: UNUSED_LIMIT_MS - 1 },
        use: "1 1",
      }),
    ).toBe(false);
  });
});

describe("recorded use", () => {
  let rootDir = "";
  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), "dev-stack-use-"));
    mkdirSync(devStatePath(rootDir, "."), { recursive: true });
  });
  afterEach(() => {
    rmSync(rootDir, { force: true, recursive: true });
  });
  const writeCounts = () => {
    writeFileSync(devStatePath(rootDir, "use-api"), "3");
    writeFileSync(devStatePath(rootDir, "use-web"), "4");
  };

  test("is unknown until both servers count", () => {
    expect(readStackUse(rootDir)).toBeNull();
    writeFileSync(devStatePath(rootDir, "use-api"), "3");
    expect(readStackUse(rootDir)).toBeNull();
    writeCounts();
    expect(readStackUse(rootDir)).not.toBeNull();
  });

  test("is unknown when a count is damaged or no longer written", () => {
    writeCounts();
    writeFileSync(devStatePath(rootDir, "use-web"), "");
    expect(readStackUse(rootDir)).toBeNull();
    writeCounts();
    const old = new Date(0);
    utimesSync(devStatePath(rootDir, "use-api"), old, old);
    expect(readStackUse(rootDir)).toBeNull();
  });

  test("moves with a command", () => {
    writeCounts();
    const before = readStackUse(rootDir);
    recordCommandUse(rootDir);
    expect(readStackUse(rootDir)).not.toBe(before);
  });

  test("a new stack forgets what the last one recorded", () => {
    writeCounts();
    writeFileSync(devStatePath(rootDir, "stopped-unused"), "");
    expect(wasStoppedUnused(rootDir)).toBe(true);
    resetStackUse(rootDir);
    expect(wasStoppedUnused(rootDir)).toBe(false);
    expect(readStackUse(rootDir)).toBeNull();
  });

  test("a watched stack is unused after the limit without a request, not before", () => {
    let clock = 0;
    writeCounts();
    const isUnused = watchStackUse({
      maxStepMs: UNUSED_LIMIT_MS,
      now: () => clock,
      rootDir,
      stopsUnused: true,
    });
    const lookLater = () => {
      clock += UNUSED_LIMIT_MS / 2;
      return isUnused();
    };
    // The counts of an earlier stack are gone, so nothing is known yet.
    expect([lookLater(), lookLater(), lookLater()]).toEqual([
      false,
      false,
      false,
    ]);
    writeCounts();
    expect([lookLater(), lookLater()]).toEqual([false, false]);
    recordCommandUse(rootDir);
    expect([lookLater(), lookLater(), lookLater()]).toEqual([
      false,
      false,
      true,
    ]);
    expect(wasStoppedUnused(rootDir)).toBe(true);
    setKeepRunning(rootDir, true);
    expect(lookLater()).toBe(false);
  });

  test("a stack started by hand or without both servers is not watched", () => {
    const asked = { STELLA_DEV_STOP_UNUSED: "true" };
    expect(stackStopsUnused(asked, true)).toBe(true);
    expect(stackStopsUnused(asked, false)).toBe(false);
    expect(stackStopsUnused({}, true)).toBe(false);
  });

  test("keeping a stack running can be asked for and taken back", () => {
    setKeepRunning(rootDir, true);
    expect(isKeptRunning(rootDir)).toBe(true);
    setKeepRunning(rootDir, false);
    expect(isKeptRunning(rootDir)).toBe(false);
  });

  test("a server records its count from the start, and an open socket as use", async () => {
    countStackUse({ isBusy: () => true, rootDir, server: "web" });
    expect(await Bun.file(devStatePath(rootDir, "use-web")).text()).toBe("1");
    expect(existsSync(devStatePath(rootDir, "use-api"))).toBe(false);
  });
});

test("counts every request but the probes, on routes and on fetch", async () => {
  let uses = 0;
  const server = Bun.serve({
    ...countServedRequests(
      {
        routes: {
          "/health": { GET: () => new Response("ok") },
          "/item/:id": (request: Bun.BunRequest<"/item/:id">) =>
            new Response(request.params.id),
          "/static": new Response("static"),
        },
        fetch: () => new Response("none", { status: 404 }),
      },
      () => {
        uses += 1;
      },
    ),
    port: 0,
    fetch: () => new Response("unused"),
  });
  try {
    const get = async (pathname: string) =>
      await (await fetch(new URL(pathname, server.url))).text();
    expect(await get("/health")).toBe("ok");
    expect(uses).toBe(0);
    expect(await get("/item/7")).toBe("7");
    expect(uses).toBe(1);
    expect(await get("/static")).toBe("static");
  } finally {
    await server.stop(true);
  }
});
