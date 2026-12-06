import { once } from "node:events";
import type { Transform } from "node:stream";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";

/**
 * Content coding for the web server's responses, negotiated per request.
 *
 * Every encoder flushes after each chunk it receives: a server-rendered
 * document streams its shell before its data resolves, and an encoder that
 * waited for more input would hold that shell back. Bun's `CompressionStream`
 * keeps its output until the input ends, so the encoders are `node:zlib`.
 */

// Quality 11 (the default) is meant for static assets compressed once; on a
// document rendered per request it costs several times gzip's CPU. Quality 5
// still beats gzip's size at a comparable cost.
const BROTLI_DOCUMENT_QUALITY = 5;

// In server preference: on equal client weight the first listed wins.
const CODINGS = [
  {
    name: "br",
    createEncoder: () =>
      createBrotliCompress({
        flush: constants.BROTLI_OPERATION_FLUSH,
        params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_DOCUMENT_QUALITY },
      }),
  },
  {
    name: "gzip",
    createEncoder: () => createGzip({ flush: constants.Z_SYNC_FLUSH }),
  },
] as const;

type Coding = (typeof CODINGS)[number];

// Text formats a server response may carry. A media type not listed (an
// image, a PDF, an archive) is already compressed or is not worth the CPU;
// `text/event-stream` is left out so a live stream is never re-framed.
const COMPRESSIBLE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/javascript",
  "application/json",
  "application/ld+json",
  "application/manifest+json",
  "application/rss+xml",
  "application/atom+xml",
  "application/xml",
  "image/svg+xml",
  "text/css",
  "text/html",
  "text/javascript",
  "text/plain",
  "text/xml",
]);

// A range answers part of the identity representation; encoding it would
// make its byte offsets refer to bytes the viewer never receives.
const PARTIAL_CONTENT_STATUS = 206;
const ACCEPT_ENCODING = "Accept-Encoding";
const WILDCARD_CODING = "*";
const VARY_ANY = "*";
// RFC 9110 qvalue: at most three decimals, between 0 and 1.
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u;

/** The weight a member's parameters give it; null when its `q` is malformed. */
const memberWeight = (parameters: readonly string[]): number | null => {
  const qualities = parameters
    .map((parameter) => parameter.trim().toLowerCase())
    .filter((parameter) => parameter.startsWith("q="));
  const quality = qualities.at(-1);
  if (quality === undefined) {
    return 1;
  }
  const value = quality.slice("q=".length).trim();
  if (!QVALUE.test(value)) {
    return null;
  }
  // The qvalue grammar allows a bare trailing point ("1."); the decimal
  // token grammar needs a digit after it.
  return parseDecimalToken(value.replace(/\.$/u, ""), {
    sign: "unsigned",
  }).unwrapOr(null);
};

/**
 * The coding to send for an `Accept-Encoding` header, or null for the
 * identity: no header, or no supported coding with a weight above 0.
 */
const codingFor = (acceptEncoding: string | null): Coding | null => {
  if (acceptEncoding === null) {
    return null;
  }
  const weights = new Map<string, number>();
  for (const member of acceptEncoding.split(",")) {
    const [name = "", ...parameters] = member.split(";");
    const coding = name.trim().toLowerCase();
    const weight = memberWeight(parameters);
    // A member with a malformed weight is ignored rather than guessed at.
    if (coding !== "" && weight !== null) {
      weights.set(coding, weight);
    }
  }
  const wildcard = weights.get(WILDCARD_CODING) ?? 0;
  let chosen: { coding: Coding; weight: number } | null = null;
  for (const coding of CODINGS) {
    const weight = weights.get(coding.name) ?? wildcard;
    if (weight > 0 && (chosen === null || weight > chosen.weight)) {
      chosen = { coding, weight };
    }
  }
  return chosen?.coding ?? null;
};

const mediaTypeOf = (headers: Headers): string | null =>
  headers.get("Content-Type")?.split(";").at(0)?.trim().toLowerCase() ?? null;

const varies = (headers: Headers, name: string): boolean =>
  headers
    .get("Vary")
    ?.split(",")
    .map((member) => member.trim().toLowerCase())
    .some((member) => member === VARY_ANY || member === name) ?? false;

// The DOM library's `Transformer` predates the `cancel` hook, which Bun calls
// when the viewer stops reading; it releases the encoder at once.
type CancellableTransformer = Transformer<Uint8Array, Uint8Array> & {
  cancel: () => void;
};

// The encoder's output, read chunk by chunk as each write is flushed.
//
// Output reaches the stream only from `transform` and `flush`, which run while
// its readable side is open. zlib finishes a write on its thread pool, so its
// output and errors can arrive after the viewer left and the stream closed;
// they land in `pending` and on a listener, never on the closed controller.
export const encodingStream = (
  encoder: Transform,
): TransformStream<Uint8Array, Uint8Array> => {
  const pending: Uint8Array[] = [];
  encoder.on("data", (chunk: Uint8Array) => {
    pending.push(chunk);
  });
  // While a hook awaits the encoder, its error fails that hook and so the
  // stream; this listener only keeps one that arrives after close from being
  // thrown by the emitter.
  encoder.on("error", () => undefined);
  const forward = (
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    for (const chunk of pending.splice(0)) {
      controller.enqueue(chunk);
    }
  };
  const written = async (chunk: Uint8Array) =>
    await new Promise<void>((resolve, reject) => {
      encoder.once("error", reject);
      encoder.write(chunk, (error) => {
        encoder.off("error", reject);
        if (error === null || error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
    });
  const transformer: CancellableTransformer = {
    transform: async (chunk, controller) => {
      await written(chunk);
      forward(controller);
    },
    flush: async (controller) => {
      const ended = once(encoder, "end");
      encoder.end();
      await ended;
      forward(controller);
    },
    cancel: () => {
      encoder.destroy();
    },
  };
  return new TransformStream(transformer);
};

/**
 * `response` encoded for `request`. A body is encoded only when it is a
 * compressible text type, not already encoded, and the request names a
 * supported coding; such a response always varies by `Accept-Encoding`,
 * whichever coding this request got. Anything else passes through unchanged.
 */
export const compressResponse = (
  request: Request,
  response: Response,
): Response => {
  const { body } = response;
  const mediaType = mediaTypeOf(response.headers);
  if (
    body === null ||
    request.method === "HEAD" ||
    response.status === PARTIAL_CONTENT_STATUS ||
    response.headers.has("Content-Encoding") ||
    mediaType === null ||
    !COMPRESSIBLE_MEDIA_TYPES.has(mediaType)
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (!varies(headers, ACCEPT_ENCODING.toLowerCase())) {
    headers.append("Vary", ACCEPT_ENCODING);
  }
  const init = {
    headers,
    status: response.status,
    statusText: response.statusText,
  };
  const coding = codingFor(request.headers.get(ACCEPT_ENCODING));
  if (coding === null) {
    return new Response(body, init);
  }
  headers.set("Content-Encoding", coding.name);
  headers.delete("Content-Length");
  return new Response(
    body.pipeThrough(encodingStream(coding.createEncoder())),
    init,
  );
};
