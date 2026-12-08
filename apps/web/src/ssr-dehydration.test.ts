import { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { afterEach, expect, spyOn, test } from "bun:test";

import { runInRequest } from "@stll/start-runtime/test-request";

import { requestDehydrationPredicate } from "@/ssr-dehydration";
import { ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX } from "@/ssr-dehydration-budget";
import { withTestServerIsomorphicHalf } from "@/testing/isomorphic-half";

// The predicate the app's router takes, built on the server inside a real
// request: what the request carries decides whether its render's state is
// capped.
const serverPredicate = () =>
  withTestServerIsomorphicHalf(() => requestDehydrationPredicate());

const client = new QueryClient();
afterEach(() => {
  client.clear();
});

const queryWith = (key: string, data: unknown) => {
  client.setQueryData([key], data);
  return (
    client.getQueryCache().find({ queryKey: [key] }) ??
    panic("Expected the seeded query")
  );
};

const overCap = () =>
  queryWith("act", { text: "x".repeat(ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX) });

const captureStderr = () => {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return { lines, restore: () => spy.mockRestore() };
};

test("an anonymous request's render leaves a read over the cap out, once logged", async () => {
  const stderr = captureStderr();
  try {
    await runInRequest(() => {
      const shouldDehydrate = serverPredicate();
      expect(shouldDehydrate(queryWith("shelf", ["Act"]))).toBe(true);
      expect(shouldDehydrate(overCap())).toBe(false);
      expect(shouldDehydrate(overCap())).toBe(false);
    }, new Request("https://stella.test/law/cze/statutes/act"));
  } finally {
    stderr.restore();
  }
  expect(stderr.lines.map((line): unknown => JSON.parse(line))).toEqual([
    {
      severity: "INFO",
      message: "ssr.dehydration_capped",
      route: "/law/cze/statutes",
      maxBytes: ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
    },
  ]);
});

test("a request with credentials ships what its reads returned", async () => {
  await runInRequest(
    () => {
      expect(serverPredicate()(overCap())).toBe(true);
    },
    new Request("https://stella.test/law/cze/statutes/act", {
      headers: { cookie: "session=member" },
    }),
  );
});

test("the browser's predicate is the app's own", () => {
  expect(requestDehydrationPredicate()(overCap())).toBe(true);
});

test("a render outside any request is held to the anonymous cap", () => {
  const stderr = captureStderr();
  try {
    expect(serverPredicate()(overCap())).toBe(false);
  } finally {
    stderr.restore();
  }
  expect(stderr.lines).toHaveLength(1);
});
