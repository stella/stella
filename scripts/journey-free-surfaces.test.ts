import { expect, test } from "bun:test";

import {
  isGuardedBy,
  journeysBuiltWith,
  mayReach,
  registeredPhoneDelivery,
  serverOnlyResources,
  uncalledWrites,
} from "./journey-free-surfaces";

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
      sources: [{ text }],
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
const delivery = `
  import { initPushDeliveryWorker } from "${worker}";
  import { testPhoneDelivery } from "@/api/tests/helpers/phone-delivery";
  testPhoneDelivery("${queue}", "a phone is alerted", initPushDeliveryWorker,
    async (sentTo, databaseUrl) => {
      await run(databaseUrl, async () => { const { body } = await sentTo(token); });
    }, "STELLA_RUN_POSTGRES_TESTS");
`;
const registered = (source: string) =>
  registeredPhoneDelivery({ file: "delivery.test.ts", source, queue, worker });

test("a phone delivery names its queue, starts its worker and reads what the phone got", () => {
  expect(registered(delivery)).toBe(true);
});

test.each([
  ["another queue", `"${queue}"`, '"timer-activity-updates"'],
  ["another worker", worker, "@/api/lib/push/timer-activity-worker"],
  ["a helper of its own", "@/api/tests/helpers/phone-delivery", "./own"],
  ["nothing read from the phone", "await sentTo(token)", "{ body: 1 }"],
  ["a second statement", "testPhoneDelivery(", "prepare(); testPhoneDelivery("],
])("a phone delivery with %s closes no queue", (_, from, to) => {
  const changed = delivery.replaceAll(from, () => to);
  expect(changed).not.toBe(delivery);
  expect(registered(changed)).toBe(false);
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
