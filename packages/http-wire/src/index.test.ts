import { expect, test } from "bun:test";
import * as v from "valibot";

import { collectEntries, parseQuery } from "./fields";
import {
  arrayFromQuery,
  booleanFromString,
  jsonFromString,
  numberFromString,
  toWireInput,
  wireValueOf,
} from "./index";
import { chain, entryFor, indexRoutes } from "./routes";

test("the wire encoder and input schemas agree on typed values and absent keys", () => {
  const count = v.pipe(v.number(), v.integer(), v.minValue(1));
  const size = numberFromString(count);
  const schema = v.object({
    size,
    archived: booleanFromString(),
    tags: arrayFromQuery(v.string()),
    page: jsonFromString(v.object({ since: v.string() })),
  });
  const values = {
    size: 12,
    archived: false,
    tags: ["a,b", "", "a,b"],
    page: { since: "2026-01-02" },
  };
  const wire = toWireInput({ ...values, skip: null, absent: undefined });
  expect(wire).toEqual({
    size: "12",
    archived: "false",
    tags: values.tags,
    page: JSON.stringify(values.page),
  });
  expect(v.parse(schema, wire)).toEqual(values);
  expect(size.pipe.some((step) => wireValueOf(step) === count)).toBe(true);
  expect(v.safeParse(size, "0").success).toBe(false);
});

test("query and form parsing keep repeated keys in order", () => {
  const query = parseQuery(
    new URL("https://example.test/?tag=x&tag=&tag=y&one=1&constructor=no"),
  );
  expect(query).toEqual({ tag: ["x", "", "y"], one: "1" });
  const form = new FormData();
  form.append("tag", "one");
  form.append("tag", "two");
  expect(collectEntries(form.entries())).toEqual({ tag: ["one", "two"] });
});

test("route dispatch preserves method identity and rejects duplicate mounts", () => {
  const get = { path: "/items", method: "GET", name: "list" } as const;
  const post = { path: "/items", method: "POST", name: "create" } as const;
  const routes = indexRoutes([get, post]);
  const path = routes.get("/items");
  expect(entryFor(path, "GET")).toBe(get);
  expect(entryFor(path, "HEAD")).toBe(get);
  expect(entryFor(path, "POST")).toBe(post);
  expect(entryFor(path, "DELETE")).toBeUndefined();
  expect(entryFor(undefined, "GET")).toBeUndefined();
  expect(() => indexRoutes([get, get])).toThrow("mounted twice");
});

test("middleware can replace context or refuse a stream before a reader runs", async () => {
  let reads = 0;
  const handle = chain(
    [
      async (request: Request, next) =>
        request.method === "POST"
          ? await next()
          : new Response(null, { status: 405 }),
      async (request, next) =>
        await next(new Request(request, { headers: { "x-step": "inner" } })),
    ],
    async (request) => {
      reads += 1;
      return new Response(await request.text(), { headers: request.headers });
    },
  );
  const denied = await handle(new Request("https://example.test/"));
  expect(denied.status).toBe(405);
  expect(reads).toBe(0);
  const response = await handle(
    new Request("https://example.test/", { method: "POST", body: "x" }),
  );
  expect(response.headers.get("x-step")).toBe("inner");
  expect(await response.text()).toBe("x");
  expect(reads).toBe(1);
});
