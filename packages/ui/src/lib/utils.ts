import type * as React from "react";

import { extendTailwindMerge } from "tailwind-merge";

const mergeClasses = extendTailwindMerge({
  extend: {
    theme: {
      shadow: ["popup", "float", "edge", "outcome-tile"],
      "inset-shadow": ["edge"],
      text: ["2xs", "3xs", "desc"],
    },
  },
});

export type ClassDictionary = Record<string, unknown>;
export type ClassArray = ClassValue[];
export type ClassValue =
  | ClassArray
  | ClassDictionary
  | ((...args: never[]) => unknown)
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined;

const isEnabled = (value: unknown): boolean =>
  value !== false &&
  value !== null &&
  value !== undefined &&
  value !== 0 &&
  value !== 0n &&
  value !== "" &&
  !Number.isNaN(value);

const toVal = (mix: ClassValue): string => {
  let out = "";
  if (typeof mix === "string") {
    return mix;
  }
  if (typeof mix === "number") {
    return mix !== 0 && !Number.isNaN(mix) ? String(mix) : "";
  }
  if (typeof mix === "object" && mix !== null) {
    if (Array.isArray(mix)) {
      for (const item of mix) {
        const nested = toVal(item);
        if (nested.length > 0) {
          if (out.length > 0) {
            out += " ";
          }
          out += nested;
        }
      }
    } else {
      for (const key in mix) {
        if (isEnabled(mix[key])) {
          if (out.length > 0) {
            out += " ";
          }
          out += key;
        }
      }
    }
  }
  return out;
};

export function cx(...inputs: ClassValue[]): string {
  let out = "";
  for (const input of inputs) {
    const value = toVal(input);
    if (value.length > 0) {
      if (out.length > 0) {
        out += " ";
      }
      out += value;
    }
  }
  return out;
}

export function cn(...inputs: ClassValue[]) {
  return mergeClasses(cx(...inputs));
}

/**
 * Compose multiple refs into a single ref callback.
 * Adapted from `@radix-ui/react-compose-refs` (MIT).
 *
 * Collects cleanup functions returned by React 19 ref
 * callbacks and returns a combined cleanup so React can
 * invoke it on unmount instead of re-calling with `null`.
 *
 * Use this rather than merging refs inline: forwarding a
 * caller's return value verbatim makes React read whatever
 * their callback happened to return as a cleanup, and warn
 * when it is neither a function nor `undefined`.
 */
export const composeRefs =
  <T>(
    ...refs: (React.Ref<T> | undefined)[]
  ): ((node: T | null) => (() => void) | undefined) =>
  (node) => {
    const cleanups: (() => void)[] = [];
    for (const ref of refs) {
      if (typeof ref === "function") {
        const cleanup = ref(node);
        if (typeof cleanup === "function") {
          cleanups.push(() => {
            cleanup();
          });
        } else if (node !== null) {
          cleanups.push(() => {
            ref(null);
          });
        }
      } else if (ref !== undefined && ref !== null) {
        ref.current = node;
        if (node !== null) {
          cleanups.push(() => {
            ref.current = null;
          });
        }
      }
    }
    if (cleanups.length > 0) {
      return () => {
        for (const cleanup of cleanups) {
          cleanup();
        }
      };
    }
    return undefined;
  };
