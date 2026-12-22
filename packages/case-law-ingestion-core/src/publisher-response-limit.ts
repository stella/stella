// parser-output-unchanged: copying the publisher's header entries preserves repeated fields and leaves the decoded body and byte ceiling unchanged.
// parser-output-unchanged: an exclusive connection reads the same body before it is released.
import { TransformStream } from "node:stream/web";

import { BodyByteLimitError } from "@stll/fetch/body-reader";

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
