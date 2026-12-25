import { panic, Result } from "better-result";
import { test } from "bun:test";

import { withTestConfig } from "@stll/test-state";

import type { BullMqQueueName } from "@/api/bullmq-queue-hosts";
import { rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import type {
  ApnsHttpRequest,
  ApnsTransport,
} from "@/api/lib/push/apns-client";
import { withTimeout } from "@/api/lib/with-timeout";

import { withCompletedSteps } from "./scenario-steps";

// Covers a cold worker and its first fetch, not a retry of the job.
const DELIVERY_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 60_000;

type PhoneWorker = (
  context: BullMqWorkerContext,
  openTransport: () => ApnsTransport,
) => { queues: readonly BullMqQueueName[]; close: () => Promise<void> };

type PhoneScenario = (
  /** The first request sent to the phone that holds this token. */
  sentTo: (token: string) => Promise<ApnsHttpRequest>,
  databaseUrl: string,
) => Promise<void>;

/** A throwaway key, spelled from parts so no key-shaped literal sits here. */
const throwawayKey = async () => {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const label = ["PRIVATE", "KEY"].join(" ");
  const body = Buffer.from(
    await crypto.subtle.exportKey("pkcs8", privateKey),
  ).toString("base64");
  return [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`].join(
    "\n",
  );
};

/** Apple's gateway, which takes everything and keeps it by the phone's token. */
const standInGateway = () => {
  const phones = new Map<string, PromiseWithResolvers<ApnsHttpRequest>>();
  const phone = (token: string) => {
    const waiting = phones.get(token) ?? Promise.withResolvers();
    phones.set(token, waiting);
    return waiting;
  };
  const transport: ApnsTransport = {
    post: async (request) => {
      phone(request.path.split("/").at(-1) ?? "").resolve(request);
      return await Promise.resolve(Result.ok({ status: 200, body: "" }));
    },
    close: () => undefined,
  };
  return {
    transport,
    sentTo: async (token: string) => await phone(token).promise,
  };
};

type PhoneDelivery = {
  queue: BullMqQueueName;
  startWorker: PhoneWorker;
  scenario: PhoneScenario;
  databaseUrl: string;
};

/** Runs the scenario, which has to wait for what the phone was sent. */
export const followPhoneDelivery = async ({
  queue,
  startWorker,
  scenario,
  databaseUrl,
}: PhoneDelivery) =>
  await withTestConfig(env, async ({ setConfig }) => {
    setConfig("APNS_KEY_ID", "KEY1234567");
    setConfig("APNS_TEAM_ID", "TEAM123456");
    setConfig("APNS_PRIVATE_KEY", await throwawayKey());
    const { sentTo, transport } = standInGateway();
    const worker = startWorker({ db: rootDb }, () => transport);
    try {
      if (!worker.queues.includes(queue)) {
        panic(`The worker does not drain ${queue}`);
      }
      await withCompletedSteps(["sent"], async (run) => {
        await scenario(
          async (token) =>
            await run(
              "sent",
              async () =>
                await withTimeout(async () => await sentTo(token), {
                  label: "phone-delivery.sent",
                  timeoutMs: DELIVERY_TIMEOUT_MS,
                }),
            ),
          databaseUrl,
        );
      });
    } finally {
      await worker.close();
    }
  });

/**
 * Registers the delivery of a queue whose jobs end on a phone, where no browser
 * journey can look: a write through its handler, the real queue and worker, and
 * the request Apple's gateway would receive. `scripts/journey-free-surfaces.ts`
 * reads which queue such a file covers.
 */
export const testPhoneDelivery = (
  queue: BullMqQueueName,
  title: string,
  startWorker: PhoneWorker,
  scenario: PhoneScenario,
  gate: "STELLA_RUN_POSTGRES_TESTS",
) => {
  if (process.env[gate] !== "true") {
    test.skip(title, () => panic("Postgres test requires the gated runner"));
    return;
  }
  const databaseUrl =
    process.env["DATABASE_URL"] || panic("Missing Postgres test database");
  test(
    title,
    async () =>
      await followPhoneDelivery({ queue, startWorker, scenario, databaseUrl }),
    TEST_TIMEOUT_MS,
  );
};
