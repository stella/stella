import { describe, expect, jest, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { rejectionOf } from "@stll/property-testing/rejection";
import type { ValkeySendCall } from "@stll/redis-config/commands";
import { coordinationKey } from "@stll/redis-config/keys";
import { deferred } from "@stll/test-kit";

import { createRootRunStateSend } from "@/api/lib/workflow/root-run-state-store";

const COMMAND_TIMEOUT_MS = 20;
const RUN_KEY = coordinationKey({ scope: "workflow-run", slot: "workspace" });

/**
 * Gives up a workspace's claim on a peer that speaks just enough RESP, takes
 * the peer away for two more, brings it back, and reports which releases the
 * peer was asked for. While away it drops connections but keeps listening, so
 * no other process can be given its port.
 */
const RECONNECT_SCENARIO = `
  import { waitFor } from "@stll/test-kit";

  const NAMES = {
    "0198e331-e578-7000-8000-000000000001": "before",
    "0198e331-e578-7000-8000-000000000002": "down",
    "0198e331-e578-7000-8000-000000000003": "down",
    "0198e331-e578-7000-8000-000000000004": "after",
  };
  const [before, firstDown, secondDown, after] = Object.keys(NAMES);
  const received = [];

  // One whole command off the front of the ASCII bytes read so far, or null
  // while part of it is still on its way.
  const takeCommand = (text) => {
    const lines = text.split("\\r\\n");
    const count = Number(lines[0].slice(1));
    // "*count", then "$length" and the argument for each, then what follows.
    if (lines.length < 2 + 2 * count) return null;
    const args = lines.slice(1, 1 + 2 * count).filter((_, i) => i % 2 === 1);
    return { args, rest: lines.slice(1 + 2 * count).join("\\r\\n") };
  };

  let isUp = true;
  const connections = new Set();
  const peer = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = "";
        if (!isUp) {
          socket.terminate();
          return;
        }
        connections.add(socket);
      },
      close(socket) {
        connections.delete(socket);
      },
      data(socket, chunk) {
        if (!isUp) return;
        socket.data += chunk.toString();
        for (;;) {
          const command = socket.data === "" ? null : takeCommand(socket.data);
          if (command === null) return;
          socket.data = command.rest;
          if (command.args[0] !== "EVAL") {
            socket.write("+OK\\r\\n");
            continue;
          }
          received.push(
            ...Object.entries(NAMES)
              .filter(([id]) => command.args.some((arg) => arg.includes(id)))
              .map(([, name]) => name),
          );
          socket.write(":1\\r\\n");
        }
      },
    },
  });
  process.env.REDIS_URL = "redis://127.0.0.1:" + peer.port;

  const { getRootWorkflowRunStateStore } = await import(
    "@/api/lib/workflow/root-run-state-store"
  );
  const store = getRootWorkflowRunStateStore();
  const release = async (workspaceId) =>
    await store
      .releaseClaim({ requestId: "run", workspaceId })
      .then(() => "sent", () => "refused");

  if ((await release(before)) !== "sent") throw new Error("never connected");
  isUp = false;
  for (const socket of connections) socket.terminate();
  const whileDown = [await release(firstDown), await release(secondDown)];

  isUp = true;
  await waitFor(
    async () => ((await release(after)) === "sent" ? true : undefined),
    { description: "the client reconnects" },
  );
  console.log(JSON.stringify({ whileDown, received }));
  peer.stop(true);
  process.exit(0);
`;

/**
 * The class this pins: run state is a lock and its bookkeeping, so a command
 * that outlived the caller it was bounded for must not be applied. Bounding
 * the wait alone does not do that — the connect keeps climbing after the
 * rejection, and a `tryClaim` sent then would hold a workspace for a request
 * that has already failed, and a release sent then would change the lock after
 * its caller was told it had not.
 */
describe("the root run-state command path", () => {
  test("does not send a command whose connection arrived after the deadline", async () => {
    jest.useFakeTimers();
    try {
      const sent: string[] = [];
      const connectGate = deferred<undefined>();
      const send = createRootRunStateSend(async () => {
        await connectGate.promise;
        return {
          send: async (...[command]: ValkeySendCall) => {
            sent.push(command);
            return await Promise.resolve("OK");
          },
        };
      }, COMMAND_TIMEOUT_MS);

      const pending = rejectionOf(send("DEL", [RUN_KEY]));
      jest.advanceTimersByTime(COMMAND_TIMEOUT_MS);
      const rejection: unknown = await pending;
      // Release the late connect so the command has its chance to be sent.
      connectGate.resolve(undefined);
      for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
      }

      expect(rejection).toMatchObject({ _tag: "TimeoutError" });
      expect(sent).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("sends a command that reached a live connection inside the bound", async () => {
    const sent: string[] = [];
    const send = createRootRunStateSend(
      async () =>
        await Promise.resolve({
          send: async (...[command]: ValkeySendCall) => {
            sent.push(command);
            return await Promise.resolve("OK");
          },
        }),
    );

    expect(await send("DEL", [RUN_KEY])).toBe("OK");
    expect(sent).toEqual(["DEL"]);
  });

  // The process-wide store on the real client, in its own process: it is one
  // instance, and another suite here may already have aimed it elsewhere.
  test("a command refused while Valkey is down never reaches it once it is back", async () => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "-e", RECONNECT_SCENARIO],
      {
        cwd: fileURLToPath(new URL("../../..", import.meta.url)),
        env: {
          PATH: process.env["PATH"],
          NODE_ENV: "test",
          STELLA_LOCAL_DEV: "1",
          DATABASE_URL: "postgres://fixture:fixture@localhost:5432/fixture",
          S3_ENDPOINT: "http://localhost:9000",
          S3_BUCKET: "fixture",
          S3_REGION: "us-east-1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
    expect(JSON.parse(stdout)).toEqual({
      whileDown: ["refused", "refused"],
      // The two in between were refused, so they must not arrive late.
      received: ["before", "after"],
    });
  });
});
