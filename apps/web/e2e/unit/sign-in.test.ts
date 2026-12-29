import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred, settledWithin } from "@stll/test-kit";

import { signInHolderPath, withSignInLock } from "../helpers/sign-in-lock";

const WORKER = path.join(import.meta.dirname, "fixtures/sign-in-worker.ts");
const TEST_TIMEOUT_MS = 40_000;

const codeRequest = v.object({
  email: v.string(),
  otp: v.optional(v.string()),
});

const running: { stop: () => Promise<void> | void }[] = [];

afterEach(async () => {
  for (const { stop } of running.splice(0)) {
    await stop();
  }
});

type ServeCodesOptions = {
  /** How many workers ask for a code before the first one gets its answer. */
  meeting?: number;
  /** May keep the answer to a sign-in back. */
  onSignIn?: () => Promise<void>;
};

/**
 * Mails codes as the API does: a new one replaces the one before it, and one
 * works once.
 */
const serveCodes = ({
  meeting = 1,
  onSignIn = async () => {},
}: ServeCodesOptions) => {
  const codes = new Map<string, string>();
  const everyoneAsked = deferred();
  const steps: ("asked" | "signed in")[] = [];
  let asked = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/dev-public/last-otp") {
        return Response.json({
          otp: codes.get(searchParams.get("email") ?? ""),
        });
      }
      const { email, otp } = v.parse(codeRequest, await request.json());
      if (otp === undefined) {
        codes.set(email, randomUUID());
        steps.push("asked");
        asked += 1;
        if (asked === meeting) {
          everyoneAsked.resolve();
        }
        // Workers that take turns never meet here, so this wait may run out.
        await Promise.allSettled([
          settledWithin(everyoneAsked.promise, {
            description: "every worker to ask for a code",
            timeoutMs: 300,
          }),
        ]);
        return Response.json({ success: true });
      }
      await onSignIn();
      if (codes.get(email) !== otp) {
        return Response.json({ code: "INVALID_OTP" }, { status: 400 });
      }
      codes.delete(email);
      steps.push("signed in");
      return Response.json({ success: true });
    },
  });
  running.push({ stop: async () => await server.stop(true) });
  return { apiUrl: server.url.origin, steps };
};

/** A process that signs `email` in once it is told to. */
const startWorker = async (apiUrl: string, email: string) => {
  const worker = Bun.spawn(["bun", WORKER, email], {
    env: { ...process.env, E2E_API_URL: apiUrl },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  running.push({ stop: () => worker.kill("SIGKILL") });
  await worker.stdout.getReader().read();
  return {
    signIn: async () => {
      await worker.stdin.end();
      return await worker.exited;
    },
    kill: async () => {
      worker.kill("SIGKILL");
      await worker.exited;
    },
  };
};

const newAddress = () => `seeded-${randomUUID()}@stella.dev`;

// timeout: three processes start and load Playwright before they sign in.
test(
  "workers that sign the same person in at the same moment all get in",
  async () => {
    const { apiUrl, steps } = serveCodes({ meeting: 3 });
    const email = newAddress();
    const workers = await Promise.all([
      startWorker(apiUrl, email),
      startWorker(apiUrl, email),
      startWorker(apiUrl, email),
    ]);

    expect(
      await Promise.all(workers.map(async ({ signIn }) => await signIn())),
    ).toEqual([0, 0, 0]);
    // Nobody asks for a code while another one is still to be used.
    expect(steps).toEqual([
      "asked",
      "signed in",
      "asked",
      "signed in",
      "asked",
      "signed in",
    ]);
  },
  TEST_TIMEOUT_MS,
);

// timeout: two processes start and load Playwright before they sign in.
test(
  "a worker that dies while it signs in leaves the turn to the next one",
  async () => {
    const reached = deferred();
    let isFirst = true;
    const { apiUrl, steps } = serveCodes({
      onSignIn: async () => {
        if (isFirst) {
          isFirst = false;
          reached.resolve();
          await deferred().promise;
        }
      },
    });
    const email = newAddress();
    const first = await startWorker(apiUrl, email);
    const second = await startWorker(apiUrl, email);
    const firstExit = first.signIn();
    await reached.promise;
    const secondExit = second.signIn();
    await first.kill();

    expect(await firstExit).not.toBe(0);
    expect(await secondExit).toBe(0);
    expect(steps).toEqual(["asked", "asked", "signed in"]);
  },
  TEST_TIMEOUT_MS,
);

test("a wait that takes too long names the person, the server and the holder", async () => {
  const apiOrigin = "http://localhost:3001";
  const email = newAddress();
  const release = deferred();
  const held = deferred();
  const holder = withSignInLock({
    apiOrigin,
    email,
    run: async () => {
      held.resolve();
      await release.promise;
    },
  });
  await held.promise;

  expect(
    await rejectionOf(
      withSignInLock({
        apiOrigin,
        email: ` ${email.toUpperCase()}`,
        waitTimeoutMs: 1,
        run: async () => {},
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining(
      `Waited 1 ms for the sign-in lock of ${apiOrigin} ${email}, held by worker none, process ${String(process.pid)}, since `,
    ),
  });
  // A holder that has the lock and has not written its name yet.
  await rm(signInHolderPath({ apiOrigin, email }));
  expect(
    await rejectionOf(
      withSignInLock({
        apiOrigin,
        email,
        waitTimeoutMs: 1,
        run: async () => {},
      }),
    ),
  ).toMatchObject({
    message: `Waited 1 ms for the sign-in lock of ${apiOrigin} ${email}, held by an unknown holder`,
  });
  // Another server has its own codes.
  expect(
    await withSignInLock({
      apiOrigin: "http://localhost:3002",
      email,
      waitTimeoutMs: 1,
      run: async () => "signed in",
    }),
  ).toBe("signed in");
  release.resolve();
  await holder;
});

test("a refused sign-in keeps its own error", async () => {
  const refusal = new TypeError("refused");
  expect(
    await rejectionOf(
      withSignInLock({
        apiOrigin: "http://localhost:3001",
        email: newAddress(),
        run: async () => await Promise.reject(refusal),
      }),
    ),
  ).toBe(refusal);
});
