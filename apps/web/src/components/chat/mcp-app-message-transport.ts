import { parseJSONRPCMessage } from "@modelcontextprotocol/client";
import type { Transport } from "@modelcontextprotocol/client";
import { Result, TaggedError } from "better-result";

const LIMITS = {
  nodes: 16_384,
  depth: 32,
  entries: 4096,
  stringChars: 1_048_576,
  totalUnits: 4_194_304,
} as const;

// Structured clone preserves aliases. Charge each occurrence as the protocol
// parser would, but keep only the current path for cycle detection.
const withinBudget = (message: unknown) => {
  let nodes = 0;
  let units = 0;
  const path = new Set<object>();
  const charge = (size: number) => {
    units += size;
    return units <= LIMITS.totalUnits;
  };
  const visit = (value: unknown, depth: number): boolean => {
    if (++nodes > LIMITS.nodes) {
      return false;
    }
    if (typeof value === "string") {
      return value.length <= LIMITS.stringChars && charge(value.length);
    }
    if (
      value === null ||
      value === undefined ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return true;
    }
    if (typeof value !== "object") {
      return false;
    }
    if (ArrayBuffer.isView(value)) {
      return charge(value.buffer.byteLength);
    }
    if (
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" &&
        value instanceof SharedArrayBuffer)
    ) {
      return charge(value.byteLength);
    }
    if (depth > LIMITS.depth || path.has(value)) {
      return false;
    }
    path.add(value);
    if (Array.isArray(value)) {
      if (value.length > LIMITS.entries) {
        return false;
      }
      for (const item of value) {
        if (!visit(item, depth + 1)) {
          return false;
        }
      }
    } else {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        return false;
      }
      let keys = 0;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) {
          continue;
        }
        if (
          ++keys > LIMITS.entries ||
          !charge(key.length) ||
          !visit(Reflect.get(value, key), depth + 1)
        ) {
          return false;
        }
      }
    }
    path.delete(value);
    return true;
  };
  return visit(message, 0);
};

class AppMessageError extends TaggedError("AppMessageError")<{
  message: string;
}> {}

// The frame transfers a private port once. Bound structured clones before SDK parsing.
export const createAppTransport = (
  port: MessagePort,
  callbacks: Pick<Transport, "onerror" | "onmessage">,
): Transport => {
  const receive = (event: MessageEvent<unknown>) => {
    if (!withinBudget(event.data)) {
      transport.onerror?.(
        new AppMessageError({
          message: "MCP App message exceeds host input limits",
        }),
      );
      return;
    }
    const parsed = Result.try(() => parseJSONRPCMessage(event.data));
    if (Result.isError(parsed)) {
      transport.onerror?.(
        new AppMessageError({ message: "Invalid MCP App message" }),
      );
      return;
    }
    transport.onmessage?.(parsed.value);
  };
  const transport: Transport = {
    ...callbacks,
    async start() {
      port.addEventListener("message", receive);
      port.start();
      await Promise.resolve();
    },
    async send(message) {
      port.postMessage(message);
      await Promise.resolve();
    },
    async close() {
      port.removeEventListener("message", receive);
      port.close();
      transport.onclose?.();
      await Promise.resolve();
    },
  };
  return transport;
};
