type Listener = (offline: boolean) => void;

let offline = false;
const listeners = new Set<Listener>();

/** Records whether the latest API call reached the server or failed on the network. */
export const reportConnectivity = (online: boolean): void => {
  const nextOffline = !online;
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
