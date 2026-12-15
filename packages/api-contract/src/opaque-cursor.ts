import type { OverrideActionContext } from "@valibot/to-json-schema";
import * as v from "valibot";

/**
 * The JSON Schema keyword that marks a string as an opaque cursor the server
 * issued: a client only passes back what a previous response returned, so a
 * shorter bound refuses no cursor the current server writes. The released
 * MCP surface check reads it to tell a cursor's shortened bound (a cursor
 * issued before the release fails to decode, and the tool says to start from
 * the first page) from a tightened input any caller could have written.
 */
export const OPAQUE_CURSOR_KEYWORD = "x-stella-opaque-cursor";

const OPAQUE_CURSOR_MARKERS = new WeakSet<object>();

/**
 * The pipe action that marks its string as an opaque, server-issued cursor.
 * The one shared cursor schema puts it in its pipe; nothing else should.
 */
export const opaqueCursorMarker = <TInput extends string>() => {
  const marker = v.metadata<TInput, Record<string, never>>({});
  OPAQUE_CURSOR_MARKERS.add(marker);
  return marker;
};

/**
 * Renders {@link opaqueCursorMarker} as {@link OPAQUE_CURSOR_KEYWORD}. Pass as
 * (or chain into) the converter's `overrideAction`.
 */
export const markOpaqueCursor = ({
  jsonSchema,
  valibotAction,
}: OverrideActionContext) =>
  OPAQUE_CURSOR_MARKERS.has(valibotAction)
    ? { ...jsonSchema, [OPAQUE_CURSOR_KEYWORD]: true }
    : undefined;

const ISSUED_CURSOR_REQUIREMENTS = new WeakSet<object>();

/**
 * Refuses a string no encoder behind the property issued. It runs on every
 * parse and the published schema leaves it out: a caller cannot act on the
 * shape of an opaque value, only on the refusal.
 */
export const issuedCursorCheck = (
  isIssued: (value: string) => boolean,
  message: string,
) => {
  // A fresh function, so registering it never marks a predicate that another
  // schema uses for something else.
  const requirement = (value: string): boolean => isIssued(value);
  ISSUED_CURSOR_REQUIREMENTS.add(requirement);
  return v.check(requirement, message);
};

/** Whether an action, or the issue it raised, is an {@link issuedCursorCheck}. */
export const isIssuedCursorCheck = (source: {
  type: string;
  requirement?: unknown;
}): boolean =>
  source.type === "check" &&
  typeof source.requirement === "function" &&
  ISSUED_CURSOR_REQUIREMENTS.has(source.requirement);
