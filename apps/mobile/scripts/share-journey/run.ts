import { panic } from "better-result";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { childExitStatus } from "@stll/scripts/src/child-exit-status";

import { readNativeClientRecord } from "../native-client";
import { developmentClientUrl } from "../sim";
import { startFixture } from "./fixture";

const app = path.resolve(import.meta.dir, "../..");
const port = v.pipe(
  v.string(),
  v.digits(),
  v.toNumber(),
  v.minValue(1024),
  v.maxValue(65_535),
);
const args = v.strictTuple([v.pipe(v.string(), v.uuid()), port, port]);

const run = async (cmd: string[]) => {
  const child = Bun.spawn(cmd, {
    cwd: app,
    stdout: "inherit",
    stderr: "inherit",
    timeout: 120_000,
  });
  await child.exited;
  if (childExitStatus(child) !== 0) {
    panic(`Failed: ${cmd.join(" ")}`);
  }
};

const waitFor = async (signal: Promise<boolean>, step: string) => {
  const timeout = AbortSignal.timeout(10_000);
  await Promise.race([
    signal,
    new Promise<never>((_resolve, reject) => {
      timeout.addEventListener(
        "abort",
        () => reject(new Error(`Timed out waiting for ${step}`)),
        { once: true },
      );
    }),
  ]);
};

export const drive = async (
  fixture: ReturnType<typeof startFixture>,
  device: {
    flow: (
      name: "fresh" | "send" | "share" | "restored",
      thread: string,
    ) => Promise<void>;
    safari: () => Promise<void>;
    screenshot: (name: "shared" | "restored") => Promise<void>;
  },
) => {
  await device.flow("fresh", fixture.thread);
  await waitFor(fixture.ready, "the development fixture handshake");
  await device.flow("send", fixture.thread);
  await waitFor(fixture.held, "the expected question");
  await device.safari();
  await device.flow("share", fixture.thread);
  await device.screenshot("shared");
  fixture.release();
  await waitFor(fixture.accepted, "turn acceptance and draft writes");
  const next = crypto.randomUUID();
  await device.flow("fresh", next);
  await waitFor(fixture.relaunched, "a second bundle load");
  await device.flow("restored", next);
  await device.screenshot("restored");
  fixture.verify();
};

const main = async () => {
  const parsed = v.safeParse(args, process.argv.slice(2));
  if (!parsed.success) {
    return panic(
      "Usage: bun run share:journey <simulator-udid> <metro-port> <fixture-port>",
    );
  }
  const [udid, metro, fixturePort] = parsed.output;
  await run([
    "xcrun",
    "simctl",
    "get_app_container",
    udid,
    "app.stll.mobile.dev",
    "app",
  ]);
  await run(["maestro", "--version"]);
  await run(["bun", "scripts/native-client.ts", "check", "ios", udid]);
  const client =
    readNativeClientRecord("ios", udid) ?? panic("Missing client record");
  const runtime = Bun.spawn(
    ["xcrun", "simctl", "getenv", udid, "SIMULATOR_RUNTIME_VERSION"],
    { stdout: "pipe", timeout: 10_000 },
  );
  const ios = (await new Response(runtime.stdout).text()).trim();
  if ((await runtime.exited) !== 0 || !ios) {
    return panic("Cannot identify the simulator runtime");
  }
  const fixture = startFixture(fixturePort);
  const out = path.resolve(
    app,
    "../../.stella-dev/evidence/share",
    fixture.thread,
  );
  mkdirSync(out, { recursive: true });
  process.stdout.write(`Evidence in ${out}\n`);
  const video = path.join(out, "journey.mp4");
  const io = ["xcrun", "simctl", "io", udid];
  const recording = Bun.spawn([...io, "recordVideo", video], {
    stderr: "inherit",
  });
  let restored = false;
  let step = "start";
  try {
    await drive(fixture, {
      flow: async (name, thread) => {
        step = name;
        await run([
          "maestro",
          "--device",
          udid,
          "test",
          "-e",
          `MAESTRO_DRAFT_CLIENT=${developmentClientUrl(metro)}`,
          "-e",
          `MAESTRO_DRAFT_THREAD=${thread}`,
          "-e",
          `MAESTRO_DRAFT_QUESTION=${fixture.question}`,
          "-e",
          `MAESTRO_DRAFT_SHARE=${fixture.share}`,
          path.join(import.meta.dir, "ios", `${name}.yaml`),
        ]);
      },
      safari: async () => {
        step = "safari";
        await run(["xcrun", "simctl", "openurl", udid, fixture.origin]);
      },
      screenshot: async (name) => {
        step = name;
        const file = path.join(out, `${name}.png`);
        await run([...io, "screenshot", file]);
        if (statSync(file).size === 0) {
          panic("Empty simulator screenshot");
        }
      },
    });
    restored = true;
  } finally {
    await fixture.stop();
    recording.kill("SIGINT");
    await recording.exited;
    await Bun.write(
      path.join(out, "trace.json"),
      JSON.stringify(
        {
          ios,
          fingerprint: client.fingerprint,
          lastStep: step,
          thread: fixture.thread,
          expected: fixture.share,
          restored,
          sends: fixture.sends(),
          events: fixture.events,
        },
        null,
        2,
      ),
    );
  }
  if (statSync(video).size === 0) {
    panic("Empty simulator recording");
  }
  return 0;
};

if (import.meta.main) {
  process.exitCode = await main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  });
}
