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
 * Clears a workspace's state on a peer that speaks just enough RESP, takes the
 * peer away for two more clears, brings it back on the same port, and reports
 * which clears the peer was asked for.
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
  const listen = (port) =>
    Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: {
        data(socket, data) {
          const commands = data.toString().split(/(?=\\*\\d+\\r\\n)/u);
          for (const command of commands) {
            if (!command.includes("DEL")) {
              socket.write("+OK\\r\\n");
              continue;
            }
            received.push(
              ...Object.entries(NAMES)
                .filter(([id]) => command.includes(id))
                .map(([, name]) => name),
            );
            socket.write(":1\\r\\n");
          }
        },
      },
    });
  const peer = listen(0);
  const { port } = peer;
  process.env.REDIS_URL = "redis://127.0.0.1:" + port;

  const { getRootWorkflowRunStateStore } = await import(
    "@/api/lib/workflow/root-run-state-store"
  );
  const store = getRootWorkflowRunStateStore();
  const clear = async (workspaceId) =>
    await store.clear(workspaceId).then(() => "sent", () => "refused");

  if ((await clear(before)) !== "sent") throw new Error("never connected");
  peer.stop(true);
  const whileDown = [await clear(firstDown), await clear(secondDown)];

  const back = listen(port);
  await waitFor(
    async () => ((await clear(after)) === "sent" ? true : undefined),
    { description: "the client reconnects" },
  );
  console.log(JSON.stringify({ whileDown, received }));
  back.stop(true);
  process.exit(0);
`;

/**
 * The class this pins: run state is a lock and its bookkeeping, so a command
 * that outlived the caller it was bounded for must not be applied. Bounding
 * the wait alone does not do that — the connect keeps climbing after the
 * rejection, and a `tryClaim` sent then would hold a workspace for a request
 * that has already failed, a `clear` sent then would delete the state of
 * whichever run claimed it next.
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
      // The two in between would each have dropped another run's claim.
      received: ["before", "after"],
    });
  });
});
