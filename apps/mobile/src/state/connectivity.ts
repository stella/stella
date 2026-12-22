import type { Result } from "better-result";

type Listener = (offline: boolean) => void;

let offline = false;
const listeners = new Set<Listener>();

/**
 * Headers prove reachability even if the body cannot be read. An abort,
 * including our own deadline, says nothing about network availability.
 */
export const reportConnectivity = (
  transport: Result<Response, { cause?: unknown }>,
): void => {
  const nextOffline = transport.status === "error";
  if (nextOffline) {
    const { cause } = transport.error;
    if (
      typeof cause === "object" &&
      cause !== null &&
      "name" in cause &&
      cause.name === "AbortError"
    ) {
      return;
    }
  }
  if (nextOffline === offline) {
    return;
  }
  offline = nextOffline;
  for (const listener of listeners) {
    listener(offline);
  }
};

export const isOffline = (): boolean => offline;

export const subscribeConnectivity = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
