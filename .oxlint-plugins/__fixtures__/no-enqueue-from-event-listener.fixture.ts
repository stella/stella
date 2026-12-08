// Passive regression fixture for
// `no-enqueue-from-event-listener/no-enqueue-from-event-listener`.

import { Duplex } from "node:stream";
import { createGzip } from "node:zlib";

// MUST flag: the listener keeps writing after the web stream has closed.
export const bridged = (): ReadableStream<Uint8Array> => {
  const encoder = createGzip();
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      encoder.on("data", (chunk: Uint8Array) => {
        // oxlint-disable-next-line no-enqueue-from-event-listener/no-enqueue-from-event-listener -- fixture: an enqueue from a Node listener must be rejected
        controller.enqueue(chunk);
      });
    },
  });
};

// Allowed: the runtime's adapter ends the web stream with the encoder.
// expect-clean: no-enqueue-from-event-listener/no-enqueue-from-event-listener
export const adapted = (
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> => body.pipeThrough(Duplex.toWeb(createGzip()));
