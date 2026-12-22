import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("reports browser requests without cancellation", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'const a = { queryKey: ["a"], queryFn: () => fetch("/a") };\nconst b = { queryKey: ["b"], queryFn: () => window.fetch("/b") };',
      {},
    ),
  ).toEqual([1, 2]);
});

test("requires threading the destructured signal into request options", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'const a = { queryKey: ["a"], queryFn: ({ signal }) => fetch("/a", { signal: other }) };',
      {},
    ),
  ).toEqual([1]);
});

test("checks imported Eden API requests", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'import { api as client } from "@/lib/api";\nconst a = { queryKey: ["a"], queryFn: () => client.example.get() };',
      {},
    ),
  ).toEqual([2]);
});

test("allows signal aliases in fetch and Eden options", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'import { api } from "@/lib/api";\nconst a = { queryKey: ["a"], queryFn: ({ signal: abort }) => fetch("/a", { signal: abort }) };\nconst b = { queryKey: ["b"], queryFn: ({ signal }) => api.example.get({ fetch: { signal } }) };',
      {},
    ),
  ).toEqual([]);
});

test("resolves stable local function and alias query functions", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'function request() { return fetch("/a"); }\nconst alias = request;\nconst a = { queryKey: ["a"], queryFn: alias };',
      {},
    ),
  ).toEqual([1]);
});

test("keeps imported mutable and nested helper requests opaque", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'import { request } from "./request";\nconst a = { queryKey: ["a"], queryFn: request };\nlet mutable = () => fetch("/a");\nconst b = { queryKey: ["b"], queryFn: mutable };\nconst c = { queryKey: ["c"], queryFn: () => { const later = () => fetch("/c"); return later; } };',
      {},
    ),
  ).toEqual([]);
});

test("ignores local fetch bindings and objects without query keys", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      'function local(fetch) { return { queryKey: ["a"], queryFn: () => fetch("/a") }; }\nconst a = { queryFn: () => fetch("/a") };',
      {},
    ),
  ).toEqual([]);
});

test("requires cancellation for every direct request", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `const options = { queryKey: ["a"], queryFn: async ({ signal }) => {
await fetch("/a", { signal });
return fetch("/b");
} };`,
    ),
  ).toEqual([3]);
});
test("allows every direct request to use the query signal", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `const options = { queryKey: ["a"], queryFn: async ({ signal }) => {
await fetch("/a", { signal });
return fetch("/b", { signal });
} };`,
    ),
  ).toEqual([]);
});

test("follows same-file helpers to the request they make", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `import { api } from "@/lib/api";
const load = async (key) => await api.items.get({ query: key });
const outer = (key) => load(key);
async function page({ id, signal }) { return fetch("/p", { headers }); }
const a = { queryKey: ["a"], queryFn: async () => await load(key) };
const b = { queryKey: ["b"], queryFn: async ({ signal }) => outer(key) };
const c = { queryKey: ["c"], queryFn: ({ signal }) => page({ id, signal }) };`,
    ),
  ).toEqual([2, 4]);
});

test("accepts helpers that hand the query signal to their request", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `import { api } from "@/lib/api";
const load = async (key, signal) => await api.items.get({ query: key, fetch: { signal } });
const save = async (body, signal) => await api.items.post(body, { fetch: { signal } });
const page = (url, { signal: abort }) => fetch(url, { signal: abort });
const whole = (options) => fetch(options.url, { signal: options.signal });
const init = (url, request) => fetch(url, request);
const list = [
  { queryKey: ["a"], queryFn: async ({ signal }) => await load(key, signal) },
  { queryKey: ["b"], queryFn: async ({ signal }) => await save(body, signal) },
  { queryKey: ["c"], queryFn: async ({ signal }) => await page("/c", { signal }) },
  { queryKey: ["d"], queryFn: async (context) => await whole({ url, signal: context.signal }) },
  { queryKey: ["e"], queryFn: async ({ signal }) => await init("/e", { signal }) },
  { queryKey: ["f"], queryFn: async ({ signal }) => {
    const read = async () => await fetch("/f", { signal });
    return await read();
  } },
];`,
    ),
  ).toEqual([]);
});

test("reports a helper that puts another signal in the query's place", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `import { api } from "@/lib/api";
const load = (signal) => fetch("/a", { signal: AbortSignal.timeout(5000) });
const list = async (signal) =>
  await api.items.get({ fetch: { signal: AbortSignal.timeout(5000) } });
const other = (signal) => { const own = new AbortController(); return fetch("/b", { signal: own.signal }); };
const a = { queryKey: ["a"], queryFn: ({ signal }) => load(signal) };
const b = { queryKey: ["b"], queryFn: ({ signal }) => list(signal) };
const c = { queryKey: ["c"], queryFn: ({ signal }) => other(signal) };`,
    ),
  ).toEqual([2, 4, 5]);
});

test("accepts the query's signal combined with another", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `const load = (signal) =>
  fetch("/a", { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
const bounded = (signal) => {
  const combined = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  return fetch("/b", { signal: combined });
};
const a = { queryKey: ["a"], queryFn: ({ signal }) => load(signal) };
const b = { queryKey: ["b"], queryFn: ({ signal }) => bounded(signal) };
const c = { queryKey: ["c"], queryFn: ({ signal }) => {
  const combined = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  return load(combined);
} };`,
    ),
  ).toEqual([]);
});

test("checks both sides of a conditional query function", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `const a = { queryKey: ["a"], queryFn: live
  ? ({ signal }) => fetch("/a", { signal })
  : () => fetch("/b") };`,
    ),
  ).toEqual([3]);
});

test("accepts a read declared to finish the paid work it starts", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `import { api } from "@/lib/api";
import { finishPaidRead as finish } from "@/lib/ai-execution/paid-read";
const write = async (id) => await api.threads({ id }).recap.post();
const a = { queryKey: ["a"], queryFn: finish(async () => await write(id)) };
const b = { queryKey: ["b"], queryFn: finish(async () =>
  await attempt(async () => await api.boxes.post({ id }))) };`,
      {
        sourcePath: "apps/web/src/features/example/queries.ts",
        cwd: "scratch",
      },
    ),
  ).toEqual([]);
});

test("rejects the paid-read declaration on a read that starts no work", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `import { api } from "@/lib/api";
import { finishPaidRead } from "@/lib/ai-execution/paid-read";
import { load } from "./load";
const list = async () => await api.items.get();
const a = { queryKey: ["a"], queryFn: finishPaidRead(list) };
const b = { queryKey: ["b"], queryFn: finishPaidRead(async () => await fetch("/b")) };
const c = { queryKey: ["c"], queryFn: finishPaidRead(load) };`,
      {
        sourcePath: "apps/web/src/features/example/queries.ts",
        cwd: "scratch",
      },
    ),
  ).toEqual([5, 6, 7]);
});

test("follows a same-file factory to the query function it returns", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `const kept = (id) => async ({ signal }) => await fetch(id, { signal });
const dropped = (id) => async () => await fetch(id);
function block(id) { const url = id; return () => fetch(url); }
const hidden = (id) => pick(id);
const a = { queryKey: ["a"], queryFn: kept("a") };
const b = { queryKey: ["b"], queryFn: dropped("b") };
const c = { queryKey: ["c"], queryFn: block("c") };
const d = { queryKey: ["d"], queryFn: hidden("d") };`,
    ),
  ).toEqual([2, 3, 8]);
});

test("ignores helpers no query function calls, and recursion ends", async () => {
  expect(
    await lintSingleRule(
      "require-query-signal",
      `const send = async () => await fetch("/send");
const walk = async (signal) => { await fetch("/w", { signal }); return walk(signal); };
const a = { queryKey: ["a"], queryFn: ({ signal }) => walk(signal) };
const onClick = () => send();`,
    ),
  ).toEqual([]);
});
