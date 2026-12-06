import { panic } from "better-result";
import { Duplex } from "node:stream";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";

/**
 * Content coding for the web server's responses, negotiated per request.
 *
 * Every encoder flushes after each chunk it receives: a server-rendered
 * document streams its shell before its data resolves, and an encoder that
 * waited for more input would hold that shell back. Bun's `CompressionStream`
 * keeps its output until the input ends, so the encoders are `node:zlib`.
 *
 * The runtime's own adapter (`Duplex.toWeb`) bridges an encoder into the
 * response. Its readable side ends only with the encoder: a viewer that stops
 * reading destroys the encoder, so a chunk still on the thread pool is
 * dropped rather than written into a closed body, and the encoder pauses
 * while the viewer is not reading. A hand-written `TransformStream` gets
 * neither: once its input has ended it never runs its `cancel` hook, and a
 * late chunk thrown from an encoder listener ends the process.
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

/** Passes each chunk on only once it is proven to be bytes. */
const bytesOnly = (): TransformStream<unknown, Uint8Array> =>
  new TransformStream<unknown, Uint8Array>({
    transform: (chunk, controller) => {
      if (chunk instanceof Uint8Array) {
        controller.enqueue(chunk);
        return;
      }
      controller.error(
        new TypeError(
          "The response encoder produced a chunk that is not bytes",
        ),
      );
    },
  });

/**
 * `encoder` as the stream pair a response body pipes through.
 *
 * `@types/node` declares `Duplex.toWeb` with its own `node:stream/web`
 * classes, which the TypeScript DOM library treats as unrelated to the global
 * streams a `Response` uses (their reader signatures differ), and gives their
 * chunks no type. The runtime has one implementation: the `instanceof` check
 * proves the pair is the global classes. The encoder accepts any chunk, so it
 * stands as a sink of the body's bytes; what it yields is checked chunk by
 * chunk before it reaches the response.
 */
export const encoderStreams = (
  encoder: Duplex,
): ReadableWritablePair<Uint8Array, Uint8Array> => {
  const { readable, writable } = Duplex.toWeb(encoder);
  if (
    !(readable instanceof ReadableStream) ||
    !(writable instanceof WritableStream)
  ) {
    return panic("Duplex.toWeb returned streams of another implementation");
  }
  const encoded: ReadableStream<unknown> = readable;
  const input: WritableStream<unknown> = writable;
  return { readable: encoded.pipeThrough(bytesOnly()), writable: input };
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
    body.pipeThrough(encoderStreams(coding.createEncoder())),
    init,
  );
};
