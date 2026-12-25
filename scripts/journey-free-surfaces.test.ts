import { expect, test } from "bun:test";

import {
  exportedNumber,
  isGuardedBy,
  journeysBuiltWith,
  mayReach,
  registeredDelayedJob,
  registeredPhoneDelivery,
  sendsToPhones,
  serverOnlyResources,
  uncalledWrites,
} from "./journey-free-surfaces";
import { queueTest } from "./workflow-registration";

const row = (id: string, route: string) =>
  `| \`${id}\` | write | stella:documents_write | — | generic invoke | \`${route}\` |`;
const CATALOG = [
  row("notes.create", "POST /v1/notes/:matterId"),
  row("notes.delete", "DELETE /v1/notes/:matterId/:noteId"),
  row("labels.create", "POST /v1/labels"),
  row("senders.list", "GET /v1/mail/allowed-senders"),
].join("\n");

const serverOnly = ({
  calls = [],
  text = "",
  untested = [],
}: { calls?: string[]; text?: string; untested?: string[] } = {}) =>
  serverOnlyResources({
    catalog: CATALOG,
    uncalled: uncalledWrites({
      catalog: CATALOG,
      calls: new Set(calls),
      sources: [{ file: "apps/web/src/notes.ts", text }],
    }),
    tested: (id) => !untested.includes(id),
  });

test("a resource no web code writes is settled by the server tests of all its writes", () => {
  expect(serverOnly()).toEqual(["notes", "labels", "senders"]);
  expect(serverOnly({ untested: ["notes.delete"] })).toEqual([
    "labels",
    "senders",
  ]);
});

test.each([
  ["the same route", { calls: ["DELETE /v1/notes/:/:"] }],
  ["an address the scan could not finish", { calls: ["POST /v1/notes/*"] }],
  ["a method the scan could not read", { calls: ["ANY /v1/notes/:"] }],
  [
    "an address written out",
    { text: `fetch(\`\${API}/v1/notes/\${matterId}\`, { method })` },
  ],
  ["an address put together", { text: 'fetch(API + "/v1/notes/" + matterId)' }],
])("a resource needs a journey again once the web calls it by %s", (_, web) => {
  expect(serverOnly(web)).toEqual(["labels", "senders"]);
});

test("a write served by GET counts as called once the web names it", () => {
  expect(serverOnly({ text: 'mail["allowed-senders"].get()' })).toEqual([
    "notes",
    "labels",
  ]);
});

test("a call reaches a route only with its method and as many segments", () => {
  const route = "POST /v1/notes/:matterId";
  expect(mayReach("POST /v1/notes/:", route)).toBe(true);
  expect(mayReach("PUT /v1/notes/:", route)).toBe(false);
  expect(mayReach("POST /v1/notes", route)).toBe(false);
  expect(mayReach("POST /v1/notes/:/:", route)).toBe(false);
  expect(mayReach("POST /v1/labels/:", route)).toBe(false);
});

const queue = "push-notifications";
const worker = "@/api/lib/push/push-delivery-worker";
const deliveryTest = queueTest("phone", queue);
const delivery = `
  import { initPushDeliveryWorker } from "${worker}";
  import { testPhoneDelivery } from "@/api/tests/helpers/phone-delivery";
  testPhoneDelivery("${queue}", "a phone is alerted", initPushDeliveryWorker,
    async (sentTo, databaseUrl) => {
      await run(databaseUrl, async () => { const { body } = await sentTo(token); });
    }, "STELLA_RUN_POSTGRES_TESTS");
`;
const registered = (source: string) =>
  registeredPhoneDelivery(deliveryTest, source);

test("a phone delivery names its queue, starts its worker and reads what the phone got", () => {
  expect(registered(delivery)).toBe(true);
});

test.each([
  ["another queue", `"${queue}"`, '"timer-activity-updates"'],
  ["another worker", worker, "@/api/lib/push/timer-activity-worker"],
  ["a helper of its own", "@/api/tests/helpers/phone-delivery", "./own"],
  ["nothing read from the phone", "await sentTo(token)", "{ body: 1 }"],
  ["a second statement", "testPhoneDelivery(", "prepare(); testPhoneDelivery("],
  ["another gate", '"STELLA_RUN_POSTGRES_TESTS"', '"STELLA_RUN_OTHER_TESTS"'],
  ["a gate by another name", '"STELLA_RUN_POSTGRES_TESTS"', "GATE"],
  ["a gate the runner cannot find", "STELLA_RUN", "\\x53TELLA_RUN"],
  ["a look only sometimes", "const {", "if (now) return; const {"],
  ["a look in a branch", "const { body } = await", "if (now) await"],
  ["a look nobody starts", "const { body } =", "const look = async () =>"],
  ["a look of its own", "const { body }", "const sentTo = own; const { body }"],
  ["the type of the worker", "import { initPush", "import type { initPush"],
])("a phone delivery with %s closes no queue", (_, from, to) => {
  const changed = delivery.replaceAll(from, () => to);
  expect(changed).not.toBe(delivery);
  expect(registered(changed)).toBe(false);
});

test("a worker sends to phones once it takes the client itself", () => {
  const client = "@/api/lib/push/apns-client";
  const sends = (source: string) => sendsToPhones("worker.ts", source);
  expect(sends(`import { createApnsClient } from "${client}";`)).toBe(true);
  expect(sends(`import type { ApnsAlert } from "${client}";`)).toBe(false);
  expect(sends(`import { type ApnsAlert } from "${client}";`)).toBe(false);
  expect(sends(`// import { createApnsClient } from "${client}"`)).toBe(false);
});

const cleanupQueue = "style-set-package-cleanup";
const cleanupWorker = "@/api/lib/style-set-package-cleanup-queue";
const delayedJob = `
  import { initCleanupWorker, CLEANUP_DELAY_MS } from "${cleanupWorker}";
  import { testDelayedJob } from "@/api/tests/helpers/delayed-job";
  const POLL_MS = 50;
  testDelayedJob("${cleanupQueue}", "the file goes later", initCleanupWorker,
    async (workerAt, databaseUrl) => {
      await run(databaseUrl, async () => {
        await workerAt("before", stays);
        await workerAt("after", goes);
      });
    }, CLEANUP_DELAY_MS, "STELLA_RUN_POSTGRES_TESTS");
`;
const modules = (seconds: string) => (file: string) =>
  file.endsWith("cleanup-queue.ts")
    ? `import { LINK_SECONDS } from "@/api/lib/links";
       export const CLEANUP_DELAY_MS = LINK_SECONDS * 1000;`
    : `export const LINK_SECONDS = ${seconds};`;
const delayed = (source: string, seconds = "15 * 60") =>
  registeredDelayedJob(
    queueTest("delayed", cleanupQueue),
    source,
    modules(seconds),
  );

test("a late job is covered by a look before and after a wait no journey can take", () => {
  expect(delayed(delayedJob)).toBe(true);
  expect(delayed(delayedJob, "60")).toBe(false);
  expect(delayed(delayedJob, "readSeconds()")).toBe(false);
});

test.each([
  ["no look before the wait ends", '"before"', '"after"'],
  ["no look after it", '"after"', '"before"'],
  ["another queue", `"${cleanupQueue}"`, '"document-naming"'],
  ["another worker", cleanupWorker, "@/api/lib/other-queue"],
  ["another gate", "STELLA_RUN_POSTGRES_TESTS", "STELLA_RUN_OTHER_TESTS"],
  [
    "a look in a branch",
    'await workerAt("after"',
    'if (now) await workerAt("after"',
  ],
  ["a wait of its own", 'CLEANUP_DELAY_MS, "STELLA', '900_000, "STELLA'],
])("a late job with %s closes no queue", (_, from, to) => {
  const changed = delayedJob.replaceAll(from, () => to);
  expect(changed).not.toBe(delayedJob);
  expect(delayed(changed)).toBe(false);
});

test("a number is read through products and imports, and nothing else", () => {
  const numberOf = (seconds: string) =>
    exportedNumber({
      module: cleanupWorker,
      name: "CLEANUP_DELAY_MS",
      load: modules(seconds),
    });
  expect(numberOf("15 * 60")).toBe(900_000);
  expect(numberOf("read()")).toBeUndefined();
});

const SWITCH = "VITE_NEW_PAGES";
const WEB_BUILD = "bun --filter @stll/web build";
const build = ({
  workflow = {},
  job = {},
  step = {},
  run = WEB_BUILD,
  before = "echo ready",
}: {
  workflow?: Record<string, string>;
  job?: Record<string, string>;
  step?: Record<string, string>;
  run?: string;
  before?: string;
}) =>
  JSON.stringify({
    env: workflow,
    jobs: { e2e: { env: job, steps: [{ run: before }, { run, env: step }] } },
  });
const ON = { [SWITCH]: "true" };
const OFF = { [SWITCH]: "false" };

test.each([
  ["the step", { step: ON }],
  ["the job", { job: ON }],
  ["the workflow", { workflow: ON }],
  ["the step over the job", { job: OFF, step: ON }],
])("the build of the journeys has a switch on by %s", (_, parts) => {
  expect(journeysBuiltWith(SWITCH, build(parts))).toBe(true);
});

test.each([
  ["nobody sets it", {}],
  ["the step turns it off", { workflow: ON, job: ON, step: OFF }],
  ["another step has it", { step: ON, run: "bun --filter @stll/api build" }],
  ["the command sets it", { step: ON, run: `${SWITCH}=false ${WEB_BUILD}` }],
  [
    "an earlier command sets it",
    { step: ON, before: `echo "${SWITCH}=false" >> "$GITHUB_ENV"` },
  ],
])("the build of the journeys has a switch off when %s", (_, parts) => {
  expect(journeysBuiltWith(SWITCH, build(parts))).toBe(false);
});

test("only a guard that ends the visit takes a page away", () => {
  const route = (body: string) =>
    `export const Route = createFileRoute("/old")({ beforeLoad: () => { ${body} } });`;
  const guarded = (body: string) =>
    isGuardedBy("oldPagesServed", "route.tsx", route(body));
  expect(guarded("if (!oldPagesServed()) { throw notFound(); }")).toBe(true);
  expect(guarded("if (!oldPagesServed()) { log(); }")).toBe(false);
  expect(guarded("if (oldPagesServed()) { throw notFound(); }")).toBe(false);
});
