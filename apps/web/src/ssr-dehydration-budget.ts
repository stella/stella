import type { Query } from "@tanstack/react-query";

import { SERVER_RENDER_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window-budget";

import { shouldDehydrateServerQuery } from "@/lib/react-query";

/**
 * The most query data one anonymous server render ships to the browser, in
 * JSON bytes. A page's own reads stay well below it: a document read is
 * bounded by `SERVER_RENDER_DOCUMENT_WINDOW`, and this leaves the rest of the
 * page four times that again. It is a backstop for a read that is not
 * bounded at its source: serializing state into the page costs the server
 * many times its JSON size, so a render never pays that for more than this.
 */
export const ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX =
  5 *
  (SERVER_RENDER_DOCUMENT_WINDOW.headBytes +
    SERVER_RENDER_DOCUMENT_WINDOW.outlineBytes);

const utf8Bytes = (text: string, limit: number): number => {
  // Each UTF-16 unit is at least one byte, so a longer text is over at once.
  if (text.length > limit) {
    return text.length;
  }
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const point = text.codePointAt(index) ?? 0;
    if (point < 0x80) {
      bytes += 1;
    } else if (point < 0x8_00) {
      bytes += 2;
    } else if (point >= 0xd8_00 && point <= 0xdf_ff) {
      // A lone surrogate: JSON writes it as a `\uXXXX` escape.
      bytes += 6;
    } else if (point < 0x1_00_00) {
      bytes += 3;
    } else {
      // A code point past the basic plane takes two UTF-16 units.
      bytes += 4;
      index += 1;
    }
  }
  return bytes;
};

/**
 * The JSON size of a value, counted only as far as `limit`: the walk stops
 * as soon as the count passes it, so measuring a huge value costs no more
 * than measuring one at the limit. Over the limit answers null. An object
 * counted once costs nothing again, here or in a later call given the same
 * `counted`: the page's serializer writes a shared object once and refers
 * to it after. Only a value within the limit adds its objects to `counted`.
 */
export const boundedJsonBytes = (
  value: unknown,
  limit: number,
  counted = new WeakSet<object>(),
): number | null => {
  let bytes = 0;
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    if (bytes > limit) {
      return null;
    }
    const next = stack.pop();
    if (typeof next === "string") {
      // Quotes; escapes are rare enough to leave to the margin.
      bytes += utf8Bytes(next, limit - bytes) + 2;
    } else if (typeof next === "number" || typeof next === "bigint") {
      bytes += String(next).length;
    } else if (typeof next === "boolean") {
      bytes += next ? 4 : 5;
    } else if (next === null || next === undefined) {
      bytes += 4;
    } else if (typeof next === "object") {
      if (counted.has(next) || seen.has(next)) {
        continue;
      }
      seen.add(next);
      if (Array.isArray(next)) {
        // At least a separator per item: a longer array is over at once.
        bytes += 2 + next.length;
        if (bytes > limit) {
          return null;
        }
        for (const item of next) {
          stack.push(item);
        }
      } else {
        bytes += 2;
        // Key by key, so a wide object stops at the limit rather than
        // listing every entry first.
        for (const key in next) {
          if (!Object.hasOwn(next, key)) {
            continue;
          }
          bytes += utf8Bytes(key, limit - bytes) + 4;
          if (bytes > limit) {
            return null;
          }
          const entry: unknown = Reflect.get(next, key);
          stack.push(entry);
        }
      }
    }
  }
  if (bytes > limit) {
    return null;
  }
  for (const object of seen) {
    counted.add(object);
  }
  return bytes;
};

type ServerDehydrationBudgetOptions = {
  maxBytes: number;
  /** Called once, for the first query the budget leaves out. */
  onCapped: (query: Query) => void;
};

/**
 * Which queries one server render ships: the ones the app would dehydrate,
 * in the order they are offered, while their data fits `maxBytes` together.
 * A query that does not fit stays out of the page, and the browser reads it
 * again itself, as it reads any query the page did not carry.
 */
export const createServerDehydrationBudget = ({
  maxBytes,
  onCapped,
}: ServerDehydrationBudgetOptions) => {
  const counted = new WeakSet<object>();
  let spent = 0;
  let capped = false;
  return (query: Query): boolean => {
    if (!shouldDehydrateServerQuery(query)) {
      return false;
    }
    const bytes = boundedJsonBytes(query.state.data, maxBytes - spent, counted);
    if (bytes === null) {
      if (!capped) {
        capped = true;
        onCapped(query);
      }
      return false;
    }
    spent += bytes;
    return true;
  };
};
