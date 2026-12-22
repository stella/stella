import type * as v from "valibot";

import type { RouteTree } from "@stll/http-wire/route-types";

import { compileBrowserResponses, undeclared } from "./browser-response";
import { chatToolGrantCoverage } from "./chat-tool-grant-coverage";
import { chatTurnJoin, chatTurnProbe } from "./chat-turn-replay";
import { contactExport } from "./contact-export";
import type { HandlerRefusals, InvalidRequestBody } from "./handler-refusal";
import type { JsonValue } from "./json-value";
import { readContact } from "./read-contact";

/** Only feature-owned operations. No handler or database type enters this graph. */
export const browserOperations = [
  chatToolGrantCoverage,
  chatTurnJoin,
  chatTurnProbe,
  contactExport,
  readContact,
] as const;
type Operation = (typeof browserOperations)[number];

type BrowserBindings = {
  probe: v.GenericSchema;
  validateCsv: (value: unknown) => boolean;
};

export const bindBrowserOperations = (bindings: BrowserBindings) =>
  browserOperations.map((operation) =>
    "wire" in operation
      ? operation
      : { ...operation, wire: operation.reader.bind(bindings) },
  );

export const createBrowserResponseContract = (bindings: BrowserBindings) =>
  compileBrowserResponses(bindBrowserOperations(bindings), undeclared);

// The chat protocol owns the transcript schema. Its consumers supply the
// inferred probe type here so this package never depends on the chat UI.
// Only the join can open a stream. The probe always returns JSON.
type RawAnswer<T, TProbe> = T extends { reader: { type: "probe" } }
  ? T extends { responseMediaType: string }
    ? Response | TProbe
    : TProbe
  : T extends { transport: { type: "file-response" } }
    ? Response
    : never;

type Definition<T extends Operation, TProbe> = {
  // The mounted handler owns only the server half of the operation.
  config: Omit<T, "reader" | "wire">;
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

type OperationTree<TProbe> = RouteTree<
  OperationRoutes<TProbe>,
  InvalidRequestBody,
  HandlerRefusals
>;

// An undefined slot in an array becomes null. In an object the key disappears.
// Required removes only a tuple's implicit missing element under exactOptionalPropertyTypes.
type WireElement<T> = T extends undefined ? null : WireValue<T>;

type CanOmit<T> = Extract<T, undefined> extends never ? false : true;

type WireObject<T> = {
  [K in keyof T as CanOmit<T[K]> extends true ? never : K]: WireValue<T[K]>;
} & {
  [K in keyof T as CanOmit<T[K]> extends true ? K : never]?: WireValue<
    Exclude<T[K], undefined>
  >;
};

type Flatten<T> = { [K in keyof T]: T[K] };

// Stop at already serializable subtrees. Recursing through arbitrary JSON
// would expand recursive metadata and erase intersections and primitive brands.
type WireValue<T> = T extends Date
  ? string
  : T extends JsonValue | ReadableStream | Blob | ArrayBuffer
    ? T
    : T extends readonly unknown[]
      ? { [K in keyof T]: WireElement<Required<T>[K]> }
      : T extends object
        ? Flatten<WireObject<T>>
        : T;

// A status key belongs to the contract even if the body is empty.
export type WireAnswer<T> = { [Code in keyof T]: WireValue<T[Code]> };

type ClientOperations<T> = T extends { response: unknown }
  ? {
      [K in keyof T]: K extends "response" ? WireAnswer<T[K]> : T[K];
    }
  : { [K in keyof T]: ClientOperations<T[K]> };

export type BrowserOperations<TProbe> = ClientOperations<OperationTree<TProbe>>;
