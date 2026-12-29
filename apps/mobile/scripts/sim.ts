// The app on an iOS simulator against this checkout's local stack, in one
// command, for a person trying it out:
//
//   bun run agent:up     start the seeded stack (once)
//   bun run mobile:sim   then this, from the repository root
//
// It reuses a booted iPhone simulator, or boots the newest iPhone on the
// newest iOS runtime; keeps its development client in step with the checkout
// (`native-client.ts ensure`, which builds only when the native fingerprint
// moved); starts Metro on a free port with the stack's API as the prefilled
// server; and opens the app. Ctrl-C stops Metro, and the simulator too when
// this run booted it, so nothing keeps running once you are done.
//
//   bun run mobile:sim --device iPad    another simulator, by part of its name
//   bun run mobile:sim stop             ends the run from another terminal
//
// A simulator costs the machine several gigabytes, so a run boots one and
// gives it back. It records itself in `.stella-dev/simulator-run.json`;
// `stop` signals that run, which stops Metro and powers off the simulator it
// booted, as Ctrl-C does, and then quits Simulator and Xcode's DeviceHub
// once no simulator is left booted.
//
// `STELLA_SERVER_URL` names another server than the stack's API.

import { Result } from "better-result";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { childExitStatus } from "@stll/scripts/src/child-exit-status";
import { readDevRuntime } from "@stll/scripts/src/dev-runtime";

import { runFlow } from "./share-journey/command";

const APP_ROOT = path.resolve(import.meta.dir, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "../..");
const DEVELOPMENT_IDENTIFIER = "app.stll.mobile.dev";
const METRO_READY_TIMEOUT_MS = 180_000;
/** The running `mobile:sim` of this checkout, for `stop` to signal. */
const RUN_PATH = path.join(REPO_ROOT, ".stella-dev", "simulator-run.json");

const simulatorListingSchema = v.object({
  devices: v.record(
    v.string(),
    v.array(
      v.object({
        udid: v.string(),
        name: v.string(),
        state: v.string(),
      }),
    ),
  ),
});

export type SimulatorListing = v.InferOutput<typeof simulatorListingSchema>;

export type SimulatorChoice = {
  readonly udid: string;
  readonly name: string;
  readonly booted: boolean;
};

/** `com.apple.CoreSimulator.SimRuntime.iOS-27-1` as [27, 1]; null for other platforms. */
const iosRuntimeVersion = (runtime: string): readonly number[] | null => {
  const version = /\.iOS-(\d+(?:-\d+)*)$/u.exec(runtime)?.[1];
  return version === undefined ? null : version.split("-").map(Number);
};

const newerFirst = (a: readonly number[], b: readonly number[]) => {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (b[index] ?? 0) - (a[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

/**
 * The simulator to run on: an iPhone that is already booted, so a second
 * device never starts beside it, otherwise an iPhone on the newest iOS
 * runtime. With `named`, the same among the simulators whose name contains
 * it ("iPad", "Duo"). Null when none is installed.
 */
export const chooseSimulator = (
  listing: SimulatorListing,
  named = "iPhone",
): SimulatorChoice | null => {
  const wanted = named.toLowerCase();
  const runtimes = Object.entries(listing.devices)
    .flatMap(([runtime, devices]) => {
      const version = iosRuntimeVersion(runtime);
      return version === null ? [] : [{ version, devices }];
    })
    .toSorted((a, b) => newerFirst(a.version, b.version));
  const iPhones = runtimes.flatMap(({ devices }) =>
    devices.filter((device) => device.name.toLowerCase().includes(wanted)),
  );
  const chosen =
    iPhones.find((device) => device.state === "Booted") ?? iPhones[0];
  return chosen === undefined
    ? null
    : {
        udid: chosen.udid,
        name: chosen.name,
        booted: chosen.state === "Booted",
      };
};

/** The link that opens a Metro bundle in the development client. */
export const developmentClientUrl = (metroPort: number) =>
  `exp+stella://?__expo_url=${encodeURIComponent(`http://127.0.0.1:${String(metroPort)}`)}`;

/**
 * The same link for a run without a person. The client opens its developer menu
 * at every start, and these switches hold for one process only.
 */
export const journeyClientUrl = (metroPort: number) =>
  `${developmentClientUrl(metroPort)}&__expo_disable_fab=1&__expo_disable_auto_launch=1&__expo_disable_onboarding=1`;

/** The server the sign-in screen is prefilled with, or why there is none. */
export const serverUrl = (
  override: string | undefined,
  stackApiUrl: string | null,
): Result<string, string> => {
  if (override !== undefined && override !== "") {
    return Result.ok(override);
  }
  return stackApiUrl === null
    ? Result.err(
        "No local stack is running for this checkout. Start it with `bun run agent:up`, or name a server in STELLA_SERVER_URL.",
      )
    : Result.ok(stackApiUrl);
};

const run = async (command: readonly string[]) => {
  const handle = Bun.spawn([...command], {
    cwd: APP_ROOT,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(handle.stdout).text(),
    new Response(handle.stderr).text(),
    handle.exited,
  ]);
  return { exitCode: childExitStatus(handle), stdout, stderr: stderr.trim() };
};

const runVisibly = async (command: readonly string[]) => {
  const handle = Bun.spawn([...command], {
    cwd: APP_ROOT,
    stderr: "inherit",
    stdout: "inherit",
  });
  await handle.exited;
  return childExitStatus(handle);
};

/** A port nothing listens on now, so this Metro never meets another checkout's. */
const freePort = () => {
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: () => undefined },
  });
  const { port } = probe;
  probe.stop(true);
  return port;
};

/** Asks Metro once a second whether it serves, until it does or the deadline passes. */
const metroReady = async (
  port: number,
  deadline = Date.now() + METRO_READY_TIMEOUT_MS,
): Promise<boolean> => {
  const status = await Result.tryPromise(async () => {
    const response = await fetch(`http://localhost:${String(port)}/status`, {
      signal: AbortSignal.timeout(2000),
    });
    return await response.text();
  });
  if (Result.isOk(status) && status.value.includes("packager-status:running")) {
    return true;
  }
  if (Date.now() >= deadline) {
    return false;
  }
  await Bun.sleep(1000);
  return await metroReady(port, deadline);
};

// /status is available before Expo has produced the first iOS manifest or
// transformed the bundle. Do that work outside the client's launch deadline.
export const prepareIosBundle = async (port: number) => {
  const origin = `http://127.0.0.1:${String(port)}`;
  const signal = AbortSignal.timeout(300_000);
  const manifest = await fetch(origin, {
    headers: { accept: "application/expo+json", "expo-platform": "ios" },
    signal,
  });
  const document: unknown = await manifest.json();
  const result = v.safeParse(
    v.object({ launchAsset: v.object({ url: v.string() }) }),
    document,
  );
  if (!manifest.ok || !result.success) {
    return false;
  }
  const asset = new URL(result.output.launchAsset.url);
  const endpoint = new URL(origin);
  endpoint.pathname = asset.pathname;
  endpoint.search = asset.search;
  const bundle = await fetch(endpoint, { signal });
  if (!bundle.ok || (await bundle.arrayBuffer()).byteLength === 0) {
    return false;
  }
  // The launcher probes with HEAD then GET on each cold launch. Serve the
  // same Expo manifest immediately, keeping the live JS and assets on Metro.
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      process.stdout.write(`iOS manifest ${request.method}\n`);
      return Response.json(document, {
        headers: {
          "content-type": "application/expo+json",
          "expo-protocol-version": "0",
        },
      });
    },
  });
};

const fail = (message: string) => {
  process.stderr.write(`${message}\n`);
  return 1;
};

const runShareJourney = async (
  udid: string,
  port: number,
  fixturePort: string,
) => {
  let launcher: Bun.Server<undefined> | undefined;
  try {
    const prepared = await Result.tryPromise(
      async () => await prepareIosBundle(port),
    );
    if (
      !Result.isOk(prepared) ||
      !prepared.value ||
      prepared.value.port === undefined
    ) {
      return fail("Metro did not serve the iOS launch bundle.");
    }
    launcher = prepared.value;
    const launchPort = prepared.value.port;
    process.stdout.write("Metro served the iOS launch bundle.\n");
    const looks = path.join(REPO_ROOT, ".stella-dev/evidence/share/look");
    mkdirSync(looks, { recursive: true });
    const values = { MAESTRO_DRAFT_CLIENT: journeyClientUrl(launchPort) } as const;
    const shoot = async (name: string) => {
      await runVisibly(["xcrun", "simctl", "io", udid, "screenshot", path.join(looks, `look-${name}.png`)]);
    };
    const appearance = async (mode: string) => {
      await runVisibly(["xcrun", "simctl", "ui", udid, "appearance", mode]);
      await Bun.sleep(3000);
    };
    await appearance("dark");
    const signedIn = await runFlow({ udid, name: "sign-in", values });
    if (signedIn.isErr()) {
      const output = path.join(REPO_ROOT, ".stella-dev/evidence/share/startup");
      mkdirSync(output, { recursive: true });
      await runVisibly([
        "xcrun",
        "simctl",
        "io",
        udid,
        "screenshot",
        path.join(output, "sign-in.png"),
      ]);
      return fail(signedIn.error.message);
    }
    const recording = Bun.spawn(["xcrun", "simctl", "io", udid, "recordVideo", path.join(looks, "look.mp4")], { stderr: "inherit" });
    let failed = 0;
    for (const name of ["look-tasks", "look-toast"] as const) {
      let running = true;
      const flow = runFlow({ udid, name, values }).finally(() => {
        running = false;
      });
      for (let shot = 0; name === "look-toast" && running && shot < 60; shot++) {
        await runVisibly(["xcrun", "simctl", "io", udid, "screenshot", "--type=jpeg", path.join(looks, `look-t${String(shot).padStart(2, "0")}.jpg`)]);
        await Bun.sleep(1500);
      }
      const ran = await flow;
      failed += ran.isErr() ? 1 : 0;
      await shoot(`3-${name}`);
      await appearance("light");
      await shoot(`4-${name}-light`);
      await appearance("dark");
    }
    recording.kill("SIGINT");
    await recording.exited;
    process.stdout.write(`Unused port ${fixturePort}. Failed looks: ${failed}\n`);
    return failed;
  } finally {
    await launcher?.stop(true);
  }
};

/** The value after `--device`, or undefined. */
export const deviceArgument = (args: readonly string[]): string | undefined => {
  const index = args.indexOf("--device");
  return index === -1 ? undefined : args[index + 1];
};

const runRecordSchema = v.object({ pid: v.number() });

/** Whether a process with this id is alive. */
const alive = (pid: number) => Result.try(() => process.kill(pid, 0)).isOk();

const bootedCount = async () => {
  const listing = await run(["xcrun", "simctl", "list", "devices", "booted"]);
  return (listing.stdout.match(/\(Booted\)/gu) ?? []).length;
};

/**
 * Ends this checkout's running `mobile:sim` as Ctrl-C would: it stops Metro
 * and powers off the simulator it booted. Then, with no simulator left
 * booted, quits Simulator and DeviceHub, which otherwise keep their memory.
 */
const stopRun = async (): Promise<number> => {
  const record = existsSync(RUN_PATH)
    ? v.safeParse(
        v.pipe(v.string(), v.parseJson(), runRecordSchema),
        readFileSync(RUN_PATH, "utf-8"),
      )
    : null;
  if (record?.success === true && alive(record.output.pid)) {
    const { pid } = record.output;
    process.stdout.write(`Stopping mobile:sim (pid ${String(pid)}).\n`);
    process.kill(pid, "SIGTERM");
    for (let waited = 0; waited < 60 && alive(pid); waited += 1) {
      await Bun.sleep(500);
    }
  } else {
    process.stdout.write("No mobile:sim is running for this checkout.\n");
  }
  rmSync(RUN_PATH, { force: true });
  const left = await bootedCount();
  if (left === 0) {
    await run(["osascript", "-e", 'quit app "Simulator"']);
    await run(["osascript", "-e", 'quit app "DeviceHub"']);
    process.stdout.write(
      "No simulator is booted; Simulator and DeviceHub quit.\n",
    );
  } else {
    process.stdout.write(
      `${String(left)} simulator(s) this run did not boot are still booted; power them off in Simulator (File > Shut Down) when no one uses them.\n`,
    );
  }
  return 0;
};

export const runSimulator = async (
  args: readonly string[],
  journey?: { server: string; port: string },
): Promise<number> => {
  if (process.platform !== "darwin") {
    return fail("The iOS simulator runs only on macOS.");
  }
  if (args[0] === "stop") {
    return await stopRun();
  }
  const server = serverUrl(
    journey?.server ?? process.env["STELLA_SERVER_URL"],
    readDevRuntime(REPO_ROOT)?.apiUrl ?? null,
  );
  if (Result.isError(server)) {
    return fail(server.error);
  }

  const listing = await run([
    "xcrun",
    "simctl",
    "list",
    "devices",
    "available",
    "--json",
  ]);
  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), simulatorListingSchema),
    listing.stdout,
  );
  if (listing.exitCode !== 0 || !parsed.success) {
    return fail(
      `Could not list simulators; is Xcode installed? ${listing.stderr}`,
    );
  }
  const named = deviceArgument(args);
  const simulator = chooseSimulator(parsed.output, named);
  if (simulator === null) {
    return fail(
      `No ${named ?? "iPhone"} simulator is installed. Add an iOS runtime in Xcode (Settings > Components).`,
    );
  }
  if (journey && simulator.booted) {
    return fail("Use a fresh CI simulator for the share journey.");
  }
  mkdirSync(path.dirname(RUN_PATH), { recursive: true });
  writeFileSync(RUN_PATH, `${JSON.stringify({ pid: process.pid })}\n`);

  const bootedHere = !simulator.booted;
  const cleanUp = async () => {
    if (bootedHere) {
      process.stdout.write(`Stopping ${simulator.name}.\n`);
      await run(["xcrun", "simctl", "shutdown", simulator.udid]);
    }
  };
  if (bootedHere) {
    process.stdout.write(`Booting ${simulator.name}.\n`);
    const boot = await run(["xcrun", "simctl", "boot", simulator.udid]);
    if (boot.exitCode !== 0) {
      return fail(`Could not boot ${simulator.name}: ${boot.stderr}`);
    }
  }
  await run([
    "open",
    "-a",
    "Simulator",
    "--args",
    "-CurrentDeviceUDID",
    simulator.udid,
  ]);

  const ensured = await runVisibly([
    "bun",
    "scripts/native-client.ts",
    "ensure",
    "ios",
    simulator.udid,
  ]);
  if (ensured !== 0) {
    await cleanUp();
    return fail("The development client could not be built or installed.");
  }

  const port = freePort();
  process.stdout.write(
    `Starting Metro on port ${String(port)}; the app signs in to ${server.value}.\n`,
  );
  const metro = Bun.spawn(
    [
      ...(journey
        ? ["node", "node_modules/expo/bin/cli"]
        : ["bunx", "--bun", "expo"]),
      "start",
      "--dev-client",
      "--port",
      String(port),
    ],
    {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        APP_VARIANT: "development",
        // Keeps Expo from prompting; Metro's log still streams here.
        CI: "1",
        EXPO_PUBLIC_STELLA_SERVER_URL: server.value,
        ...(journey ? { EXPO_PUBLIC_STELLA_DRAFT_PORT: journey.port } : {}),
      },
      stderr: "inherit",
      stdout: "inherit",
    },
  );

  let stopping = false;
  const stop = async () => {
    if (stopping) {
      return;
    }
    stopping = true;
    metro.kill("SIGINT");
    await metro.exited;
    await cleanUp();
    rmSync(RUN_PATH, { force: true });
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void stop().then(() => process.exit(130));
    });
  }

  if (!(await metroReady(port))) {
    await stop();
    return fail("Metro did not start; its output above says why.");
  }
  // A build launches the client at Expo's default bundler address, whose
  // failure page would stay over the app; it starts afresh on this Metro.
  await run([
    "xcrun",
    "simctl",
    "terminate",
    simulator.udid,
    DEVELOPMENT_IDENTIFIER,
  ]);
  if (journey) {
    try {
      return await runShareJourney(simulator.udid, port, journey.port);
    } finally {
      await stop();
    }
  }
  const opened = await run([
    "xcrun",
    "simctl",
    "openurl",
    simulator.udid,
    developmentClientUrl(port),
  ]);
  if (opened.exitCode === 0) {
    process.stdout.write(
      "The app is open on the simulator. Sign in as test@stella.dev; the sign-in page fills in the emailed code. Press Ctrl-C to stop.\n",
    );
  } else {
    // Metro keeps serving, so the app can still be opened by hand.
    process.stderr.write(
      `Could not open ${DEVELOPMENT_IDENTIFIER}: ${opened.stderr}\nOpen stella Dev on the simulator and enter http://localhost:${String(port)}, or press Ctrl-C to stop.\n`,
    );
  }

  await metro.exited;
  await stop();
  return childExitStatus(metro);
};

if (import.meta.main) {
  process.exit(await runSimulator(process.argv.slice(2)));
}
