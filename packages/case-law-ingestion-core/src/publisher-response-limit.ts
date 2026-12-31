// parser-output-unchanged: Inspect split rate-limit text before accepting an absence.
// parser-output-unchanged: The replay stream reports completion without changing the bytes passed to parsers.
// parser-output-unchanged: copying the publisher's header entries preserves repeated fields and leaves the decoded body and byte ceiling unchanged.
// parser-output-unchanged: an exclusive connection reads the same body before it is released.
import { Result } from "better-result";
import { TransformStream } from "node:stream/web";

import {
  BodyByteLimitError,
  iterateBodyWithIdleDeadline,
} from "@stll/fetch/body-reader";

/** Maximum decoded bytes one publisher response may yield. */
export const PUBLISHER_BODY_MAX_BYTES = 64 * 1024 * 1024;

const copyResponse = (
  response: Response,
  body: ReadableStream<Uint8Array> | ArrayBuffer,
): Response => {
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
  Object.defineProperties(wrapped, {
    redirected: { value: response.redirected },
    type: { value: response.type },
    url: { value: response.url },
  });
  return wrapped;
};

// A cloned stream can pull an entire archive ahead of its byte limit
// and replace the consumer's cancellation reason with a pair of reasons.
// Replay only the chunks we inspected, then pass reads and cancellation on.
export const peekPublisherResponse = async (
  response: Response,
  { limit, idleMs }: { limit: number; idleMs: number },
) => {
  if (response.body === null) {
    return { response, prefix: new Uint8Array() };
  }
  const cancellation = new AbortController();
  const stream = iterateBodyWithIdleDeadline(response, {
    idleMs,
    signal: cancellation.signal,
  });
  const chunks: Uint8Array[] = [];
  const prefix = new Uint8Array(limit);
  let length = 0;
  let first = 0;
  while (length < limit) {
    const read = await Result.tryPromise({
      try: async () => await stream.next(),
      catch: (error) => error,
    });
    if (read.isErr()) {
      // A refusal in the prefix or status still stands on its own.
      return {
        response,
        prefix: prefix.subarray(0, length),
        failure: read.error,
      };
    }
    const next = read.value;
    if (next.done) {
      break;
    }
    chunks.push(next.value);
    const bytes = next.value.subarray(0, limit - length);
    prefix.set(bytes, length);
    length += bytes.length;
    while (
      first < length &&
      /\s/u.test(String.fromCodePoint(prefix.at(first) ?? 0))
    ) {
      first++;
    }
    // A plain-text rate limit can span chunks on an apparent absence.
    if (
      response.status !== 404 &&
      response.status !== 410 &&
      first < length &&
      prefix[first] !== 0x3c &&
      prefix[first] !== 0xef
    ) {
      break;
    }
  }
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        chunks.length = 0;
      },
      async pull(controller) {
        const next = await stream.next();
        if (next.done) {
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      },
      async cancel(reason: unknown) {
        if (reason !== undefined) {
          cancellation.abort(reason);
        }
        await stream.return();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: copyResponse(response, body),
    prefix: prefix.subarray(0, length),
  };
};

/**
 * Bound a publisher response before an adapter can choose how to consume it.
 * Fetch decodes content encodings before exposing the body, so this ceiling
 * also bounds a compressed HTTP response by the bytes its parser receives.
 */
export const limitPublisherResponse = (
  response: Response,
  maxBytes = PUBLISHER_BODY_MAX_BYTES,
): Response => {
  if (response.body === null) {
    return response;
  }
  let bytes = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) {
          controller.error(
            new BodyByteLimitError({
              message: "Publisher response exceeded its byte limit",
              limit: maxBytes,
            }),
          );
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return copyResponse(response, body);
};

/** The response with its whole body in memory, under the same byte ceiling. */
export const bufferPublisherResponse = async (
  response: Response,
): Promise<Response> =>
  response.body === null
    ? response
    : copyResponse(
        response,
        await limitPublisherResponse(response).arrayBuffer(),
      );
