import { panic } from "better-result";
import * as v from "valibot";

import {
  safeHandlerErrorResponseSchemas,
  validRefusal,
} from "./handler-refusal";

export const undeclared = { type: "undeclared" } as const;

const jsonObject = {
  type: "allowed",
  mediaTypes: ["application/json"],
  accepts: (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
} as const;

export const jsonObjectAnswer = (schema: v.GenericSchema) => ({
  ...jsonObject,
  validate: (value: unknown) => v.is(schema, value),
});

const refusal = { ...jsonObject, validate: validRefusal };
const refusalStatuses = safeHandlerErrorResponseSchemas(true);

type BrowserRequest = {
  method: string;
  routeTemplate: string;
  status: number;
  query: URLSearchParams;
};

type Answer = {
  readonly type: "allowed";
  readonly mediaTypes: readonly string[];
  readonly accepts: (value: unknown, media: string) => boolean;
  readonly validate: (value: unknown, media: string) => boolean;
};

type Variant = {
  readonly type: "variant";
  readonly select: (query: URLSearchParams) => Answer | typeof undeclared;
};

type BrowserOperation = {
  method: string;
  path: string;
  wire: Readonly<Partial<Record<number, Answer | Variant>>>;
};

const responseFor = (operation: BrowserOperation, request: BrowserRequest) => {
  if (Object.hasOwn(refusalStatuses, request.status)) {
    return refusal;
  }
  const answer = operation.wire[request.status];
  return answer?.type === "variant"
    ? answer.select(request.query)
    : (answer ?? undeclared);
};

export const compileBrowserResponses = <
  T extends typeof undeclared | undefined,
>(
  operations: readonly BrowserOperation[],
  unmatched: T,
) => {
  const routes = new Map<string, BrowserOperation>();
  for (const operation of operations) {
    const key = `${operation.method} ${operation.path}`;
    if (routes.has(key)) {
      panic(`Duplicate browser operation: ${key}`);
    }
    for (const status of Object.keys(operation.wire)) {
      if (Object.hasOwn(refusalStatuses, status)) {
        panic(`Conflicting browser status: ${key} ${status}`);
      }
    }
    routes.set(key, operation);
  }
  return (request: BrowserRequest) => {
    const operation = routes.get(`${request.method} ${request.routeTemplate}`);
    if (operation === undefined) {
      return unmatched;
    }
    return responseFor(operation, request);
  };
};
