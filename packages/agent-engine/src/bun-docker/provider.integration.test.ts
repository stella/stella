import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { UserDefinedDockerNetwork } from "./api";
import { bunDockerSandbox } from "./provider";

const RUN_DOCKER_TESTS = process.env["AGENT_ENGINE_DOCKER_TEST"] === "1";
const IMAGE =
  process.env["AGENT_ENGINE_DOCKER_IMAGE"] ?? "stella/agent-sandbox:dev";
const NETWORK_MODE = process.env["AGENT_ENGINE_DOCKER_NETWORK"];
const NETWORK_CANARY_URL = process.env["AGENT_ENGINE_DOCKER_CANARY_URL"] ?? "";

const provider = bunDockerSandbox({
  image: IMAGE,
  ...(NETWORK_MODE
    ? { networkMode: UserDefinedDockerNetwork.parse(NETWORK_MODE) }
    : {}),
});

const collect = async (source: AsyncIterable<string>): Promise<string> => {
  let value = "";
  for await (const chunk of source) {
    value += chunk;
  }
  return value;
};

const inspectContainer = async (containerId: string) => {
  const process = Bun.spawn(["docker", "inspect", containerId], {
    stderr: "pipe",
    stdout: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`docker inspect failed: ${stderr.trim()}`);
  }
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error("docker inspect returned an unexpected response");
  }
  const containers: unknown[] = parsed;
  return containers.at(0);
};

const listImageContainers = async (): Promise<string[]> => {
  const process = Bun.spawn(
    ["docker", "ps", "--all", "--quiet", "--filter", `ancestor=${IMAGE}`],
    {
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`docker ps failed: ${stderr.trim()}`);
  }
  return stdout
    .split("\n")
    .filter((containerId) => containerId !== "")
    .toSorted();
};

const rejectionState = async (
  operation: Promise<unknown>,
): Promise<"rejected" | "resolved"> => {
  const [settled] = await Promise.allSettled([operation]);
  return settled.status === "fulfilled" ? "resolved" : "rejected";
};

// A Docker request has a 30 s deadline. Allow time for cleanup too, without
// changing the test deadline or retrying any operation.
const FIXTURE_TIMEOUT_MS = 60_000;

const traceDocker = Boolean(NETWORK_MODE && NETWORK_CANARY_URL);
let snapshot: Promise<number> | undefined;
const diagnostics = async (mode: "slow" | "timings") =>
  await Bun.spawn(["bash", `${import.meta.dir}/docker-phases.sh`, mode], {
    stdout: "inherit",
    stderr: "ignore",
  }).exited;

const phase = async <T>(
  name: string,
  operation: () => Promise<T>,
): Promise<T> => {
  // This signal only requests a snapshot. It never interrupts the operation.
  console.time(`Docker ${name}`);
  const slow = AbortSignal.timeout(5000);
  const onSlow = () => {
    console.info(`Docker ${name} still pending after 5 s`);
    if (traceDocker) {
      snapshot ??= diagnostics("slow");
    }
  };
  slow.addEventListener("abort", onSlow, { once: true });
  try {
    return await operation();
  } finally {
    slow.removeEventListener("abort", onSlow);
    console.timeEnd(`Docker ${name}`);
  }
};

describe.skipIf(!RUN_DOCKER_TESTS)("bun Docker provider integration", () => {
  let handle: SandboxHandle;
  // timeout: Docker starts the container and creates its workspace.
  beforeAll(async () => {
    handle = await phase("create", async () =>
      provider.create({
        env: { PROVIDER_SMOKE_MARKER: "present" },
      }),
    );
  }, FIXTURE_TIMEOUT_MS);

  // timeout: Docker removes the container before the absence check.
  afterAll(async () => {
    await phase("destroy", async () => {
      await handle.destroy();
      expect(await provider.resume({ id: handle.id })).toBeNull();
    });
  }, FIXTURE_TIMEOUT_MS);

  test("executes, streams, round-trips files, and removes the sandbox", async () => {
    const direct = await phase("first exec", async () =>
      handle.process.exec(
        'test "$PROVIDER_SMOKE_MARKER" = present && printf žluťoučký && printf warning >&2',
      ),
    );
    expect(direct).toEqual({
      exitCode: 0,
      stderr: "warning",
      stdout: "žluťoučký",
    });

    await handle.fs.write("/workspace/probe.txt", "Příliš žluťoučký kůň");
    expect(await handle.fs.read("/workspace/probe.txt")).toBe(
      "Příliš žluťoučký kůň",
    );

    const spawned = await handle.process.spawn(
      "printf stream-ready; printf stream-warning >&2",
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(spawned.stdout),
      collect(spawned.stderr),
      spawned.wait(),
    ]);
    expect({ exitCode, stderr, stdout }).toEqual({
      exitCode: 0,
      stderr: "stream-warning",
      stdout: "stream-ready",
    });

    const inspected = await inspectContainer(handle.id);
    expect(inspected).toMatchObject({
      Config: { User: "agent" },
      HostConfig: {
        Binds: null,
        CapDrop: ["ALL"],
        Memory: 2_147_483_648,
        NanoCpus: 2_000_000_000,
        PidsLimit: 256,
        ReadonlyRootfs: true,
        SecurityOpt: ["no-new-privileges"],
        Tmpfs: {
          "/home/agent": expect.stringContaining("size=256m"),
          "/tmp": expect.stringContaining("size=256m"),
          "/workspace": expect.stringContaining("size=1g"),
        },
      },
      Mounts: [],
    });
    if (NETWORK_MODE) {
      expect(inspected).toMatchObject({
        HostConfig: { ExtraHosts: null, NetworkMode: NETWORK_MODE },
      });
    }

    const socketProbe = await handle.process.exec(
      "test ! -S /var/run/docker.sock",
    );
    expect(socketProbe.exitCode).toBe(0);

    if (NETWORK_CANARY_URL) {
      const canaryProbe = await handle.process.exec(
        `node -e 'fetch(process.env.NETWORK_CANARY_URL, { signal: AbortSignal.timeout(3000) }).then(async (response) => { if (!response.ok || (await response.text()) !== "sandbox-network-canary") process.exit(1) })'`,
        { env: { NETWORK_CANARY_URL } },
      );
      expect(canaryProbe).toMatchObject({ exitCode: 0 });

      const internetProbe = await handle.process.exec(
        "node -e 'fetch(\"https://example.com\", { signal: AbortSignal.timeout(1500) }).then(() => process.exit(1), () => process.exit(0))'",
      );
      expect(internetProbe.exitCode).toBe(0);

      const directInternetProbe = await handle.process.exec(
        'node -e \'const socket = require("node:net").createConnection({ host: "1.1.1.1", port: 443 }); socket.setTimeout(1500); socket.on("connect", () => process.exit(1)); socket.on("error", () => process.exit(0)); socket.on("timeout", () => process.exit(0))\'',
      );
      expect(directInternetProbe.exitCode).toBe(0);

      const hostAliasProbe = await handle.process.exec(
        'node -e \'require("node:dns").promises.lookup("host.docker.internal").then(() => process.exit(1), () => process.exit(0))\'',
      );
      expect(hostAliasProbe.exitCode).toBe(0);
    }
  });
});

describe.skipIf(!RUN_DOCKER_TESTS)("bun Docker provider lifecycle", () => {
  test("kill terminates the sandbox even when wait is not observed", async () => {
    const handle = await provider.create({});
    expect((await provider.resume({ id: handle.id }))?.id).toBe(handle.id);
    const spawned = await handle.process.spawn("sleep 300");

    await spawned.kill();

    expect(await provider.resume({ id: handle.id })).toBeNull();
    // Lifecycle cleanup is deliberately idempotent after process cancellation.
    await handle.destroy();
    expect(await provider.resume({ id: handle.id })).toBeNull();
  });

  test("an external abort removes the sandbox and its running process", async () => {
    const handle = await provider.create({});
    const controller = new AbortController();
    const spawned = await handle.process.spawn("sleep 300", {
      signal: controller.signal,
    });

    controller.abort();

    expect(await rejectionState(spawned.wait())).toBe("rejected");
    expect(await provider.resume({ id: handle.id })).toBeNull();
  });

  test("a process timeout removes the sandbox even before spawn returns", async () => {
    const handle = await provider.create({});
    const runUntilTimeout = async (): Promise<void> => {
      const spawned = await handle.process.spawn("sleep 300", {
        signal: AbortSignal.timeout(100),
      });
      await spawned.wait();
    };

    expect(await rejectionState(runUntilTimeout())).toBe("rejected");
    expect(await provider.resume({ id: handle.id })).toBeNull();
  });

  test("a failed container start leaves no partial sandbox behind", async () => {
    const containersBefore = await listImageContainers();
    const failingProvider = bunDockerSandbox({
      image: IMAGE,
      workdir: "/proc/stella-agent-invalid",
      ...(NETWORK_MODE
        ? { networkMode: UserDefinedDockerNetwork.parse(NETWORK_MODE) }
        : {}),
    });

    expect(await rejectionState(failingProvider.create({}))).toBe("rejected");

    expect(await listImageContainers()).toEqual(containersBefore);
  });
});

describe.skipIf(!RUN_DOCKER_TESTS)("bun Docker provider concurrency", () => {
  let handles: SandboxHandle[];
  // timeout: Docker starts both containers and prepares both workspaces.
  beforeAll(async () => {
    handles = await phase("create pair", async () =>
      Promise.all([
        provider.create({ env: { ISOLATION_MARKER: "first" } }),
        provider.create({ env: { ISOLATION_MARKER: "second" } }),
      ]),
    );
  }, FIXTURE_TIMEOUT_MS);

  // timeout: Docker removes both containers before the absence checks.
  afterAll(async () => {
    await phase("destroy pair", async () => {
      await Promise.all(handles.map(async (handle) => handle.destroy()));
      expect(
        await Promise.all(
          handles.map(async (handle) => provider.resume({ id: handle.id })),
        ),
      ).toEqual([null, null]);
    });
  }, FIXTURE_TIMEOUT_MS);

  test("concurrent sandboxes stay isolated and clean up independently", async () => {
    const results = await Promise.all(
      handles.map(async (handle) => {
        await handle.fs.write(
          "/workspace/isolation.txt",
          (await handle.process.exec('printf %s "$ISOLATION_MARKER"')).stdout,
        );
        return await handle.fs.read("/workspace/isolation.txt");
      }),
    );
    expect(results).toEqual(["first", "second"]);
  });
});

if (RUN_DOCKER_TESTS && traceDocker) {
  // timeout: Collect bounded Docker events after the suite has finished.
  afterAll(async () => {
    await snapshot;
    await diagnostics("timings");
  }, FIXTURE_TIMEOUT_MS);
}
