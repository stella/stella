// Whether someone is signed in, held outside the components that show it.
// Android recreates the screen within one process (Back and open again, a new
// text size), so a component's own state would start over from the launch.

import type { AccessTokenSource } from "./session";

export type SessionState =
  | {
      readonly status: "signed-out";
      /** The server ended the previous session, so the sign-in screen says so. */
      readonly ended: boolean;
    }
  | { readonly status: "signed-in"; readonly source: AccessTokenSource };

export type SessionStateStore = {
  readonly read: () => SessionState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setState: (change: (current: SessionState) => SessionState) => void;
};

/** `restored`: the session the launch found, or undefined without one. */
export const createSessionStateStore = (
  restored: AccessTokenSource | undefined,
): SessionStateStore => {
  let state: SessionState =
    restored === undefined || restored.session() === undefined
      ? { status: "signed-out", ended: false }
      : { status: "signed-in", source: restored };
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState: (change) => {
      const updated = change(state);
      if (updated === state) {
        return;
      }
      state = updated;
      for (const listener of listeners) {
        listener();
      }
    },
  };
};
