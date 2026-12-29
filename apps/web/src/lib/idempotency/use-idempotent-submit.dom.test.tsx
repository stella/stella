import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, renderHook } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { releaseClientKeyedState } =
  await import("@/lib/account/query-client-state");
const { useIdempotentSubmit } = await import("./use-idempotent-submit");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

type Payment = { invoice: string; amount: number };
type Reply = Promise<{ error: null }>;

/** Starts a submission from a view of its own, which is gone before the reply. */
const fromLeftView = async (
  client: InstanceType<typeof QueryClient>,
  invoice: string,
  start: (submit: ReturnType<typeof useIdempotentSubmit>) => Reply,
) => {
  const view = renderHook(() => useIdempotentSubmit(["payment", invoice]), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const attempts: Reply[] = [];
  act(() => {
    attempts.push(start(view.result.current));
  });
  view.unmount();
  return await (attempts.at(0) ?? panic("The submission did not start"));
};

const pay = (
  client: InstanceType<typeof QueryClient>,
  { invoice, amount }: Payment,
  reply: () => Reply,
) => {
  const sent: string[] = [];
  const attempt = fromLeftView(client, invoice, async (submit) =>
    submit.run({
      operation: "payments.create",
      body: { amount },
      send: async (_body, request) => {
        sent.push(request.headers["Idempotency-Key"]);
        return await reply();
      },
    }),
  );
  return { attempt, id: sent.at(0) ?? panic("The payment was not sent") };
};

type DatedPayment = Payment & { today: string };

/** The same payment, dated automatically. */
const payToday = (
  client: InstanceType<typeof QueryClient>,
  { invoice, amount, today }: DatedPayment,
  reply: () => Reply,
) => {
  const sent: { id: string; day: string }[] = [];
  const attempt = fromLeftView(client, invoice, async (submit) =>
    submit.runDated({
      operation: "payments.create",
      body: { amount },
      day: { type: "automatic", today },
      send: async (_body, { day, headers }) => {
        sent.push({ id: headers["Idempotency-Key"], day });
        return await reply();
      },
    }),
  );
  return {
    attempt,
    sent: sent.at(0) ?? panic("The payment was not sent"),
  };
};

const answered = async (): Reply => await Promise.resolve({ error: null });
const lost = async (): Reply => {
  await Promise.resolve();
  throw new TypeError("Reply lost");
};

const step = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom("answered", "lost") },
  { weight: 1, arbitrary: fc.constant("visitor left") },
);

test("a keyed submission keeps one id per body until its answer or its visitor's leave", async () => {
  await assertProperty(
    "a keyed submission keeps one id per body until its answer or its visitor's leave",
    fc.asyncProperty(
      fc.array(
        fc.record({
          event: step,
          invoice: fc.constantFrom("one", "two"),
          amount: fc.constantFrom(100, 200),
        }),
        { minLength: 2, maxLength: 12 },
      ),
      async (steps) => {
        const client = new QueryClient();
        const unanswered = new Map<string, string>();
        const used = new Set<string>();
        for (const { event, ...payment } of steps) {
          if (event === "visitor left") {
            releaseClientKeyedState(client);
            unanswered.clear();
            continue;
          }
          const { attempt, id } = pay(
            client,
            payment,
            event === "lost" ? lost : answered,
          );
          const body = JSON.stringify(payment);
          const open = unanswered.get(body);
          if (open === undefined) {
            expect(used.has(id)).toBe(false);
          } else {
            expect(id).toBe(open);
          }
          used.add(id);
          if (event === "lost") {
            expect(await rejectionOf(attempt)).toBeInstanceOf(TypeError);
            unanswered.set(body, id);
          } else {
            await attempt;
            unanswered.delete(body);
          }
        }
        client.clear();
      },
    ),
  );
});

test("a submission answered after its visitor left keeps out of the next one's", async () => {
  const client = new QueryClient();
  const payment = { invoice: "one", amount: 100 };
  const reply = Promise.withResolvers<{ error: null }>();
  const first = pay(client, payment, async () => await reply.promise);

  releaseClientKeyedState(client);
  const next = pay(client, payment, lost);
  expect(await rejectionOf(next.attempt)).toBeInstanceOf(TypeError);
  reply.resolve({ error: null });
  await first.attempt;

  const retried = pay(client, payment, answered);
  await retried.attempt;
  expect(next.id).not.toBe(first.id);
  expect(retried.id).toBe(next.id);
  client.clear();
});

const day = fc
  .integer({ min: 0, max: 2 })
  .map((days) =>
    Temporal.PlainDate.from("2026-01-05").add({ days }).toString(),
  );

test("a keyed dated submission keeps its id and its first day until its answer or its visitor's leave", async () => {
  await assertProperty(
    "a keyed dated submission keeps its id and its first day until its answer or its visitor's leave",
    fc.asyncProperty(
      fc.array(
        fc.record({
          event: step,
          invoice: fc.constantFrom("one", "two"),
          amount: fc.constantFrom(100, 200),
          today: day,
        }),
        { minLength: 2, maxLength: 12 },
      ),
      async (steps) => {
        const client = new QueryClient();
        const unanswered = new Map<string, { id: string; day: string }>();
        const used = new Set<string>();
        for (const { event, today, ...payment } of steps) {
          if (event === "visitor left") {
            releaseClientKeyedState(client);
            unanswered.clear();
            continue;
          }
          const { attempt, sent } = payToday(
            client,
            { ...payment, today },
            event === "lost" ? lost : answered,
          );
          const body = JSON.stringify(payment);
          const open = unanswered.get(body);
          if (open === undefined) {
            expect(sent.day).toBe(today);
            expect(used.has(sent.id)).toBe(false);
          } else {
            expect(sent).toEqual(open);
          }
          used.add(sent.id);
          if (event === "lost") {
            expect(await rejectionOf(attempt)).toBeInstanceOf(TypeError);
            unanswered.set(body, sent);
          } else {
            await attempt;
            unanswered.delete(body);
          }
        }
        client.clear();
      },
    ),
  );
});

test("a file picked again after a lost reply repeats its submission", async () => {
  const { result } = renderHook(() => useIdempotentSubmit());
  const keys: string[] = [];
  const upload = async (content: string, reply: () => Reply) =>
    await result.current.run({
      operation: "templates.create",
      body: { name: "Lease", file: new File([content], "lease.docx") },
      send: async (_body, { headers }) => {
        keys.push(headers["Idempotency-Key"]);
        return await reply();
      },
    });

  await rejectionOf(upload("first", lost));
  await upload("other", answered);
  await upload("first", answered);
  await upload("first", answered);

  expect(keys.at(1)).not.toBe(keys.at(0));
  expect(keys.at(2)).toBe(keys.at(0) ?? "");
  expect(keys.at(3)).not.toBe(keys.at(0));
});
