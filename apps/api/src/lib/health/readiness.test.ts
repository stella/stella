import { afterAll, describe, expect, test } from "bun:test";

import { TimeoutError } from "@stll/concurrency/with-timeout";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import type {
  ReadinessDependency,
  ReadinessProbes,
} from "@/api/lib/health/readiness";

const testState = createTestState({ file: import.meta.path, config: envBase });

/** The commands the fake server below has been asked to answer. */
const receivedCommands: string[] = [];

// A RESP3 server that answers the handshake and PING and nothing else. The
// Redis probe only means something when a real Bun client runs it (see
// `probeRedis`), and a real client needs a real socket to speak to.
const fakeRedis = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data: (socket, data) => {
      // Every command here is argument-free, so each bulk string in the frame
      // is a command name.
      for (const line of data.toString().split("\r\n")) {
        if (line === "HELLO") {
          receivedCommands.push(line);
          socket.write("%1\r\n$6\r\nserver\r\n$4\r\nfake\r\n");
        } else if (line === "PING") {
          receivedCommands.push(line);
          socket.write("+PONG\r\n");
        }
      }
    },
  },
});

// The client reads validated configuration, which another suite may have loaded.
testState.setConfig("REDIS_URL", `redis://127.0.0.1:${fakeRedis.port}`);

const {
  API_READINESS_DEPENDENCIES,
  READINESS_DEPENDENCY,
  createRawSourceErasureReadinessProbe,
  probeObjectStorageReadiness,
  probeRedis,
  runReadinessProbes,
} = await import("@/api/lib/health/readiness");

afterAll(() => {
  fakeRedis.stop(true);
});

const successfulProbes = (calls: ReadinessDependency[]): ReadinessProbes => ({
  [READINESS_DEPENDENCY.database]: async () => {
    calls.push(READINESS_DEPENDENCY.database);
  },
  [READINESS_DEPENDENCY.documentConverter]: async () => {
    calls.push(READINESS_DEPENDENCY.documentConverter);
  },
  [READINESS_DEPENDENCY.objectStorage]: async () => {
    calls.push(READINESS_DEPENDENCY.objectStorage);
  },
  [READINESS_DEPENDENCY.rawSourceErasure]: async () => {
    calls.push(READINESS_DEPENDENCY.rawSourceErasure);
  },
  [READINESS_DEPENDENCY.redis]: async () => {
    calls.push(READINESS_DEPENDENCY.redis);
  },
  [READINESS_DEPENDENCY.scheduledJobs]: async () => {
    calls.push(READINESS_DEPENDENCY.scheduledJobs);
  },
});

describe("the Redis readiness probe", () => {
  test("sends its command on the connection it has just opened", async () => {
    // The probe builds a client and sends PING at once, with no connect() in
    // between: the command is issued while the socket and the RESP handshake
    // are still in flight. That is the shape of every "create then send" call
    // site, and a client that rejects such a command reports the dependency
    // as unavailable for as long as the process runs.
    await probeRedis(new AbortController().signal);

    expect(receivedCommands).toContain("PING");
  });
});

describe("API dependency readiness", () => {
  test("provisions a readable marker without requiring bucket listing", async () => {
    const calls: string[] = [];
    let markerExists = false;

    await probeObjectStorageReadiness(
      {
        read: async () => {
          calls.push("read");
          if (!markerExists) {
            throw Object.assign(new Error("Access denied"), {
              name: "AccessDenied",
            });
          }
        },
        write: async () => {
          calls.push("write");
          markerExists = true;
        },
      },
      new AbortController().signal,
    );

    expect(calls).toEqual(["read", "write", "read"]);
  });

  test("reads an existing marker without rewriting it", async () => {
    const calls: string[] = [];
    await probeObjectStorageReadiness(
      {
        read: async () => {
          calls.push("read");
        },
        write: async () => {
          calls.push("write");
        },
      },
      new AbortController().signal,
    );
    expect(calls).toEqual(["read"]);
  });

  test("a role that may not delete raw sources is not ready until it may", async () => {
    const calls: string[] = [];
    let mayDelete = false;
    const probe = createRawSourceErasureReadinessProbe({
      list: async () => {
        calls.push("list");
      },
      delete: async () => {
        calls.push("delete");
        if (!mayDelete) {
          throw Object.assign(new Error("Access denied"), {
            name: "AccessDenied",
          });
        }
      },
    });
    const signal = new AbortController().signal;

    const refused = await rejectionOf(probe(signal));
    expect(refused).toMatchObject({ message: "Access denied" });
    mayDelete = true;
    await probe(signal);
    // Proven once, then not asked again: every delete adds a marker.
    await probe(signal);

    expect(calls).toEqual(["list", "delete", "list", "delete"]);
  });

  test("exercises the declared dependency set in both directions", async () => {
    const calls: ReadinessDependency[] = [];
    expect(await runReadinessProbes(successfulProbes(calls))).toEqual({
      status: "ready",
    });
    expect(calls.toSorted()).toEqual(API_READINESS_DEPENDENCIES.toSorted());
  });

  test("names each dependency's timeout distinctly", async () => {
    const timeouts = new Map<ReadinessDependency, TimeoutError>();
    const probes = successfulProbes([]);
    for (const dependency of API_READINESS_DEPENDENCIES) {
      probes[dependency] = async (signal) =>
        await new Promise<void>((_resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              if (signal.reason instanceof TimeoutError) {
                timeouts.set(dependency, signal.reason);
              }
            },
            { once: true },
          );
        });
    }

    await runReadinessProbes(probes, 1);

    const database = timeouts.get(READINESS_DEPENDENCY.database);
    const redis = timeouts.get(READINESS_DEPENDENCY.redis);
    expect(database?.label).toBe("database readiness probe");
    expect(redis?.label).toBe("redis readiness probe");
    expect(database?.label).not.toBe(redis?.label);
  });

  test.each(API_READINESS_DEPENDENCIES)(
    "reports a failed production dependency: %s",
    async (failedDependency) => {
      const calls: ReadinessDependency[] = [];
      const probes = successfulProbes(calls);
      probes[failedDependency] = async () => {
        calls.push(failedDependency);
        throw new Error("production dependency unavailable");
      };

      expect(await runReadinessProbes(probes)).toEqual({
        status: "not-ready",
        failed: [failedDependency],
      });
      expect(calls.toSorted()).toEqual(API_READINESS_DEPENDENCIES.toSorted());
    },
  );
});
