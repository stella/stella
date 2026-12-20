import type { RouteTree } from "@stll/http-wire/route-types";

import type { chatToolGrantCoverage } from "./chat-tool-grant-coverage";
import type { chatTurnJoin, chatTurnProbe } from "./chat-turn-replay";
import type { contactExport } from "./contact-export";
import type { JsonValue } from "./json-value";
import type { readContact } from "./read-contact";

/** Only feature-owned operations. No handler or database type enters this graph. */
type Replay = typeof chatTurnJoin | typeof chatTurnProbe;
type Operation =
  | typeof chatToolGrantCoverage
  | typeof contactExport
  | typeof readContact
  | Replay;

// The chat protocol owns the transcript schema. Its consumers supply the
// inferred probe type here so this package never depends on the chat UI.
// Both replay methods share a handler whose raw answer can also be an SSE stream.
type RawAnswer<T, TProbe> = T extends Replay
  ? Response | TProbe
  : T extends { transport: { type: "file-response" } }
    ? Response
    : never;

type Definition<T extends Operation, TProbe> = {
  config: T;
  handler: () => Promise<RawAnswer<T, TProbe>>;
};

export type OperationRoutes<TProbe> = {
  [P in Operation["path"]]: {
    [M in Extract<Operation, { path: P }>["method"]]: Definition<
      Extract<Operation, { path: P; method: M }>,
      TProbe
    >;
  };
};

export type OperationTree<TProbe> = RouteTree<OperationRoutes<TProbe>>;

// Stop at already serializable subtrees. Recursing through arbitrary JSON
// would expand recursive metadata and erase intersections and primitive brands.
export type WireAnswer<T> = T extends Date
  ? string
  : T extends JsonValue | Response
    ? T
    : T extends object
      ? { [K in keyof T]: WireAnswer<T[K]> }
      : T;
