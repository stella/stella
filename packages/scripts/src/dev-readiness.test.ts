import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { assertProperty } from "@stll/property-testing";

import { pollHttpStartup, startupOutput, startupWatch } from "./dev-readiness";

const waiting = { step: "Web server", state: "binding", lastLine: "building" };

test("startup can take many stall windows while output grows", async () => {
  await assertProperty(
    "startup can take many stall windows while output grows",
    fc.property(
      fc.array(fc.integer({ min: 60_001, max: 119_999 }), {
        minLength: 4,
        maxLength: 20,
      }),
      (gaps) => {
        let time = 0;
        const watch = startupWatch(() => time);
        let output = 0;
        expect(watch({ ...waiting, output })).toBeUndefined();
        for (const gap of gaps) {
          time += gap;
          expect(watch({ ...waiting, output })).toBeUndefined();
          output += 1;
          expect(watch({ ...waiting, output })).toBeUndefined();
        }
        time += 120_000;
        expect(watch({ ...waiting, output })).toContain(
          "Web server stalled for 120s (binding). Last output: building",
        );
      },
    ),
  );
});

test("new states extend startup but cycling between old states stalls", () => {
  let time = 0;
  const watch = startupWatch(() => time);
  expect(watch(waiting)).toBeUndefined();
  time = 110_000;
  expect(watch({ ...waiting, state: "HTTP 503" })).toBeUndefined();
  time = 200_000;
  expect(watch(waiting)).toBeUndefined();
  time = 230_000;
  expect(watch({ ...waiting, state: "HTTP 503" })).toContain("stalled");
});

test("process exit overrides fresh progress immediately", () => {
  const watch = startupWatch(() => 0);
  expect(watch({ ...waiting, failure: "exited with code 1", output: 1 })).toBe(
    "Web server exited with code 1. Last output: building",
  );
});

test("forwarded output preserves partial lines and repeated messages count", async () => {
  const output = startupOutput();
  let forwarded = "";
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      forwarded += chunk.toString();
      done();
    },
  });
  const chunks = ["load", "ing\nload", "ing\n"];
  await output.forward(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    }),
    destination,
  );
  expect(forwarded).toBe(chunks.join(""));
  expect(output.sample()).toEqual({ output: 16, lastLine: "loading" });
});

test("one cold render survives slow headers and a streaming body", async () => {
  let time = 0;
  let requests = 0;
  let body = "";
  const headers = Promise.withResolvers<Response>();
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const controller = new AbortController();
  const result = await pollHttpStartup({
    label: "Web server",
    sample: () => ({ output: Math.min(time, 140_000), lastLine: "rendering" }),
    now: () => time,
    signal: controller.signal,
    request: async ({ signal, timeout }) => {
      expect(timeout).toBe(false);
      requests += 1;
      expect(signal?.aborted).toBe(false);
      if (requests === 1) {
        return new Response("large error page", { status: 503 });
      }
      return headers.promise;
    },
    sleep: async () => {
      await setImmediate();
      time += 20_000;
      if (time === 160_000) {
        headers.resolve(new Response(stream.readable));
      }
      if (time === 240_000 || time === 320_000) {
        await writer.write(new TextEncoder().encode("html"));
      }
      if (time === 400_000) {
        await writer.close();
      }
    },
    validate: (response, text) => {
      if (!response.ok) {
        return "warming";
      }
      body = text;
      return undefined;
    },
  });
  expect(result).toBeUndefined();
  expect(requests).toBe(2);
  expect(body).toBe("htmlhtml");
});

test("a request with no headers or child output stalls", async () => {
  let time = 0;
  const result = await pollHttpStartup({
    label: "Web server",
    sample: () => ({ output: 0, lastLine: "rendering" }),
    now: () => time,
    signal: new AbortController().signal,
    request: async () => new Promise<Response>(() => {}),
    sleep: async () => {
      time += 1000;
    },
    validate: () => undefined,
  });
  expect(time).toBe(120_000);
  expect(result).toContain(
    "Web server stalled for 120s (waiting for headers). Last output: rendering",
  );
});

test("noisy retry loops still have a two-hour limit", () => {
  let time = 0;
  const watch = startupWatch(() => time);
  for (; time < 7_200_000; time += 60_000) {
    expect(watch({ ...waiting, output: time })).toBeUndefined();
  }
  expect(watch({ ...waiting, output: time })).toContain(
    "two-hour startup limit",
  );
});

test("identical failed responses cannot extend the wait forever", async () => {
  let time = 0;
  let requests = 0;
  const result = await pollHttpStartup({
    label: "Web server",
    sample: () => ({ output: 0, lastLine: "starting" }),
    now: () => time,
    signal: new AbortController().signal,
    request: async () => {
      requests += 1;
      return new Response("unavailable", { status: 503 });
    },
    sleep: async () => {
      await setImmediate();
      time += 1000;
    },
    validate: () => "not ready",
  });
  expect(requests).toBeGreaterThan(1);
  expect(time).toBeLessThan(150_000);
  expect(result).toContain("stalled");
});

test("repeated connection failures retain the probe diagnostic on stall", async () => {
  let time = 0;
  const result = await pollHttpStartup({
    label: "Web server",
    sample: () => ({ output: 0, lastLine: "starting" }),
    now: () => time,
    signal: new AbortController().signal,
    request: async () => {
      throw new TypeError("connection refused");
    },
    sleep: async () => {
      await setImmediate();
      time += 10_000;
    },
    validate: () => undefined,
  });
  expect(result).toBe(
    "Web server stalled for 120s (connection refused). Last output: starting",
  );
});
