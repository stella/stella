import { describe, expect, test } from "bun:test";
import { PassThrough, Transform } from "node:stream";
import { brotliDecompressSync, constants, gunzipSync } from "node:zlib";

import { rejectionOf } from "@stll/property-testing/rejection";
import { settledWithin } from "@stll/test-kit";

import { compressResponse, encoderStreams } from "./response-compression";

const HTML_TYPE = "text/html; charset=utf-8";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const request = (acceptEncoding?: string, method = "GET") =>
  new Request("https://stella.test/law/cze/statutes/fixture", {
    method,
    headers:
      acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding },
  });

const htmlResponse = (
  body: BodyInit | null,
  headers: Record<string, string> = {},
) =>
  new Response(body, {
    headers: { "Content-Type": HTML_TYPE, ...headers },
  });

// Decodes what has arrived so far; a flushed prefix decodes on its own.
const decode = (coding: string | null, bytes: Uint8Array): string => {
  switch (coding) {
    case "gzip":
      return decoder.decode(
        gunzipSync(bytes, { finishFlush: constants.Z_SYNC_FLUSH }),
      );
    case "br":
      return decoder.decode(
        brotliDecompressSync(bytes, {
          finishFlush: constants.BROTLI_OPERATION_FLUSH,
        }),
      );
    case null:
      return decoder.decode(bytes);
    default:
      throw new Error(`unexpected coding ${coding}`);
  }
};

const bodyBytes = async (response: Response) =>
  new Uint8Array(await response.arrayBuffer());

describe("Accept-Encoding negotiation", () => {
  const table: readonly (readonly [string | undefined, string | null])[] = [
    [undefined, null],
    ["", null],
    ["identity", null],
    ["deflate", null],
    ["zstd", null],
    ["gzip", "gzip"],
    ["GZip", "gzip"],
    ["br", "br"],
    ["gzip, deflate, br", "br"],
    ["gzip, deflate, br, zstd", "br"],
    // Equal weights fall to the server's preference.
    ["gzip;q=0.8, br;q=0.8", "br"],
    [" gzip ; q=0.8 , br ; Q=0.8 ", "br"],
    ["br;q=0.5, gzip", "gzip"],
    ["br;q=0.1, gzip;q=0.9", "gzip"],
    ["gzip;q=0.001", "gzip"],
    ["gzip;q=1.000", "gzip"],
    ["gzip;q=1.", "gzip"],
    ["gzip;q=0.", null],
    ["gzip;q=0", null],
    ["gzip;q=0.000", null],
    ["gzip;q=0, br;q=0", null],
    ["br;q=0, gzip", "gzip"],
    ["*", "br"],
    ["*;q=0", null],
    ["gzip;q=0, *", "br"],
    ["br;q=0, *;q=0.5", "gzip"],
    ["br;q=0, gzip;q=0, *", null],
    // A malformed weight drops its member instead of being guessed at.
    ["gzip;q=1.5", null],
    ["gzip;q=0.5.", null],
    ["gzip;q=0.0001", null],
    ["gzip;q=abc", null],
    ["gzip;q=", null],
    ["br;q=x, gzip", "gzip"],
  ];
  for (const [acceptEncoding, expected] of table) {
    test(`${JSON.stringify(acceptEncoding ?? null)} -> ${expected ?? "identity"}`, async () => {
      const response = compressResponse(
        request(acceptEncoding),
        htmlResponse("<html><body>fixture</body></html>"),
      );
      expect(response.headers.get("Content-Encoding")).toBe(expected);
      expect(decode(expected, await bodyBytes(response))).toBe(
        "<html><body>fixture</body></html>",
      );
    });
  }
});

describe("what is encoded", () => {
  const encodedTypes = [
    "text/html",
    "Text/HTML ; charset=UTF-8",
    "text/css",
    "text/plain;charset=utf-8",
    "text/javascript",
    "application/javascript",
    "application/json",
    "application/xml",
    "image/svg+xml",
  ];
  for (const contentType of encodedTypes) {
    test(`${contentType} is encoded`, async () => {
      const response = compressResponse(
        request("gzip"),
        new Response("fixture", { headers: { "Content-Type": contentType } }),
      );
      expect(response.headers.get("Content-Encoding")).toBe("gzip");
      expect(decode("gzip", await bodyBytes(response))).toBe("fixture");
    });
  }

  const passedThrough: readonly (readonly [string, () => Response])[] = [
    [
      "an event stream",
      () =>
        new Response("data: 1\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }),
    ],
    [
      "an image",
      () =>
        new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "Content-Type": "image/png" },
        }),
    ],
    [
      "a PDF",
      () =>
        new Response("%PDF-1.7", {
          headers: { "Content-Type": "application/pdf" },
        }),
    ],
    ["a body without a type", () => new Response(new Uint8Array([1, 2, 3]))],
    [
      "an already encoded body",
      () => htmlResponse("<html></html>", { "Content-Encoding": "identity" }),
    ],
    ["a 204", () => new Response(null, { status: 204 })],
    [
      "a 206",
      () =>
        new Response("<html>", {
          status: 206,
          headers: {
            "Content-Type": HTML_TYPE,
            "Content-Range": "bytes 0-5/99",
          },
        }),
    ],
    [
      "a 304",
      () =>
        new Response(null, {
          status: 304,
          headers: { "Content-Type": HTML_TYPE },
        }),
    ],
    [
      "a bodyless redirect",
      () =>
        new Response(null, {
          status: 302,
          headers: { "Content-Type": HTML_TYPE, Location: "/auth" },
        }),
    ],
  ];
  for (const [name, respond] of passedThrough) {
    test(`${name} passes through unchanged`, () => {
      const original = respond();
      const response = compressResponse(request("gzip, br"), original);
      expect(response).toBe(original);
      expect(response.headers.get("Vary")).toBeNull();
    });
  }

  test("a HEAD request passes through unchanged", () => {
    const original = htmlResponse(null, { "Content-Length": "42" });
    const response = compressResponse(request("gzip", "HEAD"), original);
    expect(response).toBe(original);
    expect(response.headers.get("Content-Encoding")).toBeNull();
  });

  test("an encoded body keeps its status and other headers and drops its length", async () => {
    const response = compressResponse(
      request("gzip"),
      new Response("<html>missing</html>", {
        status: 404,
        statusText: "Not Found",
        headers: {
          "Content-Type": HTML_TYPE,
          "Content-Length": "20",
          "Cache-Control": "private, no-store",
        },
      }),
    );
    expect(response.status).toBe(404);
    expect(response.statusText).toBe("Not Found");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(decode("gzip", await bodyBytes(response))).toBe(
      "<html>missing</html>",
    );
  });
});

describe("Vary", () => {
  const table: readonly (readonly [
    string | undefined,
    string | undefined,
    string,
  ])[] = [
    [undefined, "gzip", "Accept-Encoding"],
    // The identity answer varies too, so a cache never hands it to a viewer
    // that accepts gzip, nor gzip to one that does not.
    [undefined, undefined, "Accept-Encoding"],
    [
      "Accept-Language, Cookie",
      "gzip",
      "Accept-Language, Cookie, Accept-Encoding",
    ],
    [
      "Accept-Language, Cookie",
      undefined,
      "Accept-Language, Cookie, Accept-Encoding",
    ],
    ["accept-encoding", "gzip", "accept-encoding"],
    ["Cookie, Accept-Encoding", "br", "Cookie, Accept-Encoding"],
    ["*", "gzip", "*"],
  ];
  for (const [vary, acceptEncoding, expected] of table) {
    test(`${vary ?? "none"} with ${acceptEncoding ?? "no Accept-Encoding"} -> ${expected}`, async () => {
      const response = compressResponse(
        request(acceptEncoding),
        htmlResponse("<html></html>", vary === undefined ? {} : { Vary: vary }),
      );
      expect(response.headers.get("Vary")).toBe(expected);
      await response.arrayBuffer();
    });
  }
});

// A statute-sized document: repeated structure with varied text, about 400 KB.
const largeDocument = () => {
  const sections = Array.from(
    { length: 4000 },
    (_, index) =>
      `<section id="p${String(index)}"><h2>§ ${String(index)}</h2><p>Provision ${String(index * 7919)} applies to ${String((index * 104_729) % 9973)} cases.</p></section>`,
  );
  return `<!doctype html><html><head><title>Fixture</title></head><body>${sections.join("")}</body></html>`;
};

// A body that arrives in pieces, as a streamed render sends it.
const chunked = (text: string, size: number) => {
  const bytes = encoder.encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) {
        controller.enqueue(bytes.slice(offset, offset + size));
      }
      controller.close();
    },
  });
};

describe("round trip", () => {
  for (const coding of ["gzip", "br"]) {
    test(`a large streamed document decodes to the same bytes with ${coding}`, async () => {
      const html = largeDocument();
      expect(html.length).toBeGreaterThan(350_000);
      const response = compressResponse(
        request(coding),
        htmlResponse(chunked(html, 16 * 1024)),
      );
      expect(response.headers.get("Content-Encoding")).toBe(coding);
      const bytes = await bodyBytes(response);
      expect(decode(coding, bytes)).toBe(html);
      expect(bytes.byteLength).toBeLessThan(
        encoder.encode(html).byteLength / 4,
      );
    });
  }
});

describe("streaming", () => {
  for (const coding of ["gzip", "br"]) {
    test(`with ${coding}, the first chunk arrives decodable before the second is produced`, async () => {
      const shell = "<!doctype html><html><body><main>Shell</main>";
      const rest = "<script>data</script></body></html>";
      let produceRest!: () => void;
      const restProduced = new Promise<void>((resolve) => {
        produceRest = resolve;
      });
      let restSent = false;
      const response = compressResponse(
        request(coding),
        htmlResponse(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(shell));
              await restProduced;
              restSent = true;
              controller.enqueue(encoder.encode(rest));
              controller.close();
            },
          }),
        ),
      );
      const reader = response.body?.getReader();
      if (reader === undefined) {
        throw new Error("an encoded response has a body");
      }
      const first = await reader.read();
      expect(restSent).toBe(false);
      expect(first.done).toBe(false);
      const received = [first.value ?? new Uint8Array()];
      expect(decode(coding, Buffer.concat(received))).toBe(shell);

      produceRest();
      for (
        let next = await reader.read();
        !next.done;
        next = await reader.read()
      ) {
        received.push(next.value);
      }
      expect(decode(coding, Buffer.concat(received))).toBe(shell + rest);
    });
  }

  test("a body that fails mid-stream fails the encoded body instead of ending it", async () => {
    const response = compressResponse(
      request("gzip"),
      htmlResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("<html><body>"));
            controller.error(new Error("render broke mid-document"));
          },
        }),
      ),
    );
    expect(response.headers.get("Content-Encoding")).toBe("gzip");
    expect(await rejectionOf(response.arrayBuffer())).toMatchObject({
      message: "render broke mid-document",
    });
  });

  test("output and errors the encoder emits after the viewer left never reach the closed stream", async () => {
    // zlib finishes a write on its thread pool, so both can land after the
    // stream closed; this encoder emits them on demand.
    const late = new PassThrough();
    const reader = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("<html><body>"));
      },
    })
      .pipeThrough(encoderStreams(late))
      .getReader();
    await reader.read();
    await reader.cancel("viewer left");

    expect(() =>
      late.emit("data", encoder.encode("<main>late</main>")),
    ).not.toThrow();
    expect(() => late.emit("error", new Error("late failure"))).not.toThrow();
  });

  test("an encoder that fails mid-write fails the encoded body instead of hanging", async () => {
    // Never completes a write on its own, as an encoder that errored instead.
    const writing = Promise.withResolvers<undefined>();
    const stuck = new Transform({
      transform: () => {
        writing.resolve(undefined);
      },
    });
    const encoded = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("<html><body>"));
          controller.close();
        },
      }).pipeThrough(encoderStreams(stuck)),
    ).arrayBuffer();
    await writing.promise;
    stuck.emit("error", new Error("encoder failed"));
    expect(await rejectionOf(encoded)).toMatchObject({
      message: "encoder failed",
    });
  });

  test("a viewer that stops reading cancels the body behind the encoder", async () => {
    const cancelled = Promise.withResolvers<unknown>();
    const response = compressResponse(
      request("gzip"),
      htmlResponse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("<html><body>"));
          },
          cancel(reason) {
            cancelled.resolve(reason);
          },
        }),
      ),
    );
    const reader = response.body?.getReader();
    if (reader === undefined) {
      throw new Error("an encoded response has a body");
    }
    await reader.read();
    await reader.cancel("viewer left");
    expect(await cancelled.promise).toBe("viewer left");
  });

  const bodyReader = (response: Response) => {
    const { body } = response;
    if (body === null) {
      throw new Error("an encoded response has a body");
    }
    return body.getReader();
  };

  // A body the test produces by hand, as a streamed render produces it.
  const handFedBody = () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const cancelled = Promise.withResolvers<unknown>();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      cancel(reason) {
        cancelled.resolve(reason);
      },
    });
    return {
      stream,
      cancelled: cancelled.promise,
      send: (bytes: Uint8Array) => {
        source.enqueue(bytes);
      },
      end: () => {
        source.close();
      },
      fail: (error: Error) => {
        source.error(error);
      },
    };
  };

  const readAll = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    for (
      let next = await reader.read();
      !next.done;
      next = await reader.read()
    ) {
      // Each chunk is dropped; only how the body ends matters.
    }
  };

  const shell = encoder.encode(largeDocument().slice(0, 16 * 1024));
  const rest = encoder.encode(largeDocument().slice(16 * 1024, 32 * 1024));

  // The encoder compresses on the thread pool, so its output lands a few
  // turns after each write. Each scenario runs with its decisive step taken
  // 0, 1, 2, ... microtask turns later, three times over, so some attempt
  // lands inside every window between a write and its callback. An encoder
  // callback that throws into the process fails the scenario.
  const TURNS = 60;
  const ROUNDS = 3;
  const passTurns = async (turns: number) => {
    for (let turn = 0; turn < turns; turn++) {
      await Promise.resolve();
    }
  };
  const acrossInterleavings = async (
    coding: string,
    attempt: (turns: number) => Promise<void>,
  ) => {
    const uncaught: unknown[] = [];
    const recordUncaught = (error: unknown) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", recordUncaught);
    try {
      for (let round = 0; round < ROUNDS; round++) {
        for (let turns = 0; turns < TURNS; turns++) {
          await attempt(turns);
        }
      }
      // The last attempt's late callbacks land while this body encodes.
      await bodyBytes(
        compressResponse(request(coding), htmlResponse(chunked("<p>", 3))),
      );
    } finally {
      process.off("uncaughtException", recordUncaught);
    }
    expect(uncaught).toEqual([]);
  };

  for (const coding of ["gzip", "br"]) {
    test(`with ${coding}, a viewer that leaves while the body is still rendering releases it quietly`, async () => {
      await acrossInterleavings(coding, async (turns) => {
        const body = handFedBody();
        const reader = bodyReader(
          compressResponse(request(coding), htmlResponse(body.stream)),
        );
        body.send(shell);
        await reader.read();
        body.send(rest);
        await passTurns(turns);
        await settledWithin(reader.cancel("viewer left"), {
          description: `the viewer's cancel after ${String(turns)} turns`,
        });
        expect(
          await settledWithin(body.cancelled, {
            description: "the render to be cancelled",
          }),
        ).toBe("viewer left");
      });
    });

    test(`with ${coding}, a viewer that leaves while the encoder finishes ends the body quietly`, async () => {
      await acrossInterleavings(coding, async (turns) => {
        const body = handFedBody();
        const reader = bodyReader(
          compressResponse(request(coding), htmlResponse(body.stream)),
        );
        body.send(shell);
        await reader.read();
        body.end();
        await passTurns(turns);
        await settledWithin(reader.cancel("viewer left"), {
          description: `the viewer's cancel after ${String(turns)} turns`,
        });
      });
    });

    test(`with ${coding}, a viewer that leaves with encoded chunks still queued ends the body quietly`, async () => {
      const document = largeDocument();
      await acrossInterleavings(coding, async (turns) => {
        const reader = bodyReader(
          compressResponse(
            request(coding),
            htmlResponse(chunked(document, 16 * 1024)),
          ),
        );
        await reader.read();
        await passTurns(turns);
        await settledWithin(reader.cancel("viewer left"), {
          description: `the viewer's cancel after ${String(turns)} turns`,
        });
      });
    });

    test(`with ${coding}, a render that fails while the encoder works fails the body quietly`, async () => {
      await acrossInterleavings(coding, async (turns) => {
        const body = handFedBody();
        const reader = bodyReader(
          compressResponse(request(coding), htmlResponse(body.stream)),
        );
        body.send(shell);
        await reader.read();
        body.send(rest);
        await passTurns(turns);
        body.fail(new Error("render broke mid-document"));
        expect(
          await settledWithin(rejectionOf(readAll(reader)), {
            description: `the failed body after ${String(turns)} turns`,
          }),
        ).toMatchObject({ message: "render broke mid-document" });
      });
    });
  }
});
