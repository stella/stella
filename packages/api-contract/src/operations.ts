import { panic } from "better-result";
import * as v from "valibot";

import type { RouteTree } from "@stll/http-wire/route-types";

import { chatToolGrantCoverage } from "./chat-tool-grant-coverage";
import { chatTurnJoin, chatTurnProbe } from "./chat-turn-replay";
import { contactDetailsWireSchema } from "./contact-details";
import {
  contactExport,
  contactExportSchema,
  matchesContactExportEnvelope,
  resolveContactExportVariant,
} from "./contact-export";
import {
  type HandlerRefusals,
  type InvalidRequestBody,
  safeHandlerErrorResponseSchemas,
  validRefusal,
} from "./handler-refusal";
import type { JsonValue } from "./json-value";
import { readContact } from "./read-contact";

/** Only feature-owned operations. No handler or database type enters this graph. */
type Replay = typeof chatTurnJoin | typeof chatTurnProbe;
export const browserOperations = [
  chatToolGrantCoverage,
  chatTurnJoin,
  chatTurnProbe,
  contactExport,
  readContact,
] as const;
type Operation = (typeof browserOperations)[number];

const refusalStatuses = safeHandlerErrorResponseSchemas(true);
const jsonObject = {
  type: "allowed",
  mediaTypes: ["application/json"],
  accepts: (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
} as const;
const undeclared = { type: "undeclared" } as const;

/** The pilot is closed. A miss must never silently select the legacy decoder. */
export const createBrowserResponseContract =
  ({
    probe,
    validateCsv,
  }: {
    probe: v.GenericSchema;
    validateCsv: (value: unknown) => boolean;
  }) =>
  ({
    method,
    routeTemplate,
    query,
    status,
  }: {
    method: string;
    routeTemplate: string;
    query: URLSearchParams;
    status: number;
  }) => {
    const operation = browserOperations.find(
      (entry) => entry.method === method && entry.path === routeTemplate,
    );
    if (!operation) {
      return undeclared;
    }
    if (Object.hasOwn(refusalStatuses, status)) {
      return { ...jsonObject, validate: validRefusal };
    }
    if (status !== 200) {
      return undeclared;
    }
    // A second method needs its own status and representation policy.
    operation.method satisfies "GET";
    switch (operation.path) {
      case contactExport.path: {
        const parsed = v.safeParse(operation.query, Object.fromEntries(query));
        if (!parsed.success || query.getAll("format").length > 1) {
          return undeclared;
        }
        const variant = resolveContactExportVariant(parsed.output);
        return {
          type: "allowed",
          mediaTypes: [variant.mediaType],
          validate:
            variant.format === "json"
              ? (value: unknown) => v.is(contactExportSchema, value)
              : validateCsv,
          accepts:
            variant.format === "json"
              ? matchesContactExportEnvelope
              : (value: unknown) =>
                  typeof value === "string" && value.length > 0,
        } as const;
      }
      case chatTurnJoin.path:
        return {
          type: "allowed",
          mediaTypes: [...jsonObject.mediaTypes, operation.responseMediaType],
          validate: (value: unknown, media: string) =>
            media === operation.responseMediaType || v.is(probe, value),
          accepts: (value: unknown, media: string) =>
            media === operation.responseMediaType
              ? value instanceof ReadableStream
              : jsonObject.accepts(value),
        } as const;
      case chatTurnProbe.path:
        return {
          ...jsonObject,
          validate: (value: unknown) => v.is(probe, value),
        };
      case readContact.path:
        return {
          ...jsonObject,
          validate: (value: unknown) => v.is(contactDetailsWireSchema, value),
        };
      case chatToolGrantCoverage.path:
        return {
          ...jsonObject,
          validate: (value: unknown) => v.is(operation.response[200], value),
        };
      default:
        operation satisfies never;
        return panic("Missing browser response contract");
    }
  };

// The chat protocol owns the transcript schema. Its consumers supply the
// inferred probe type here so this package never depends on the chat UI.
// Only the join can open a stream. The probe always returns JSON.
type RawAnswer<T, TProbe> = T extends Replay
  ? T extends typeof chatTurnJoin
    ? Response | TProbe
    : TProbe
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
