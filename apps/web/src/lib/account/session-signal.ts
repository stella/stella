import { Result } from "better-result";

import { deviceStorage } from "@/lib/account/browser-storage";
import { createRandomValue } from "@/lib/uuid";

/** What a tab tells the others about the session they share. */
export const SESSION_CHANGE = {
  /** A sign-in, another organization, a saved account field: read it again. */
  updated: "updated",
  /** The person signed out: whatever a tab last read, its member is gone. */
  signedOut: "signed-out",
} as const;

export type SessionChange =
  (typeof SESSION_CHANGE)[keyof typeof SESSION_CHANGE];

/** A note about the session whose content this tab does not know. */
export const UNKNOWN_SESSION_CHANGE = "unknown";

/** What a tab hears: a change it knows, or one it has to read for itself. */
export type HeardSessionChange = SessionChange | typeof UNKNOWN_SESSION_CHANGE;

/**
 * A note between the tabs of one browser that their session changed. It says
 * how, and carries nothing else: a session that ended by itself keeps the page
 * a person was working on, a sign-out never does, and no tab could tell the
 * two apart from its own reads.
 * It travels by `BroadcastChannel`, or through storage where a browser has
 * no channels.
 */
export const SESSION_CHANNEL_NAME = "stella.session";
export const SESSION_SIGNAL_KEY = "stella.session-signal";

const SESSION_SIGNAL_TYPE = "session-changed";

type SessionSignal = {
  type: typeof SESSION_SIGNAL_TYPE;
  change: SessionChange;
  sender: string;
  nonce: string;
};

/**
 * This tab, so it can tell its own notes from the others'. Built from
 * `getRandomValues`, which pages served over plain http also have.
 */
const TAB_ID = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
  byte.toString(16).padStart(2, "0"),
).join("");

const isSentBy = (note: unknown, tabId: string): boolean =>
  typeof note === "object" &&
  note !== null &&
  "sender" in note &&
  note.sender === tabId;

const isSessionChange = (value: unknown): value is SessionChange =>
  Object.values(SESSION_CHANGE).some((change) => change === value);

/**
 * Tabs of one browser can run different versions of the app, and only session
 * notes travel here: one this tab cannot read still says the session changed.
 */
const changeIn = (note: unknown): HeardSessionChange =>
  typeof note === "object" &&
  note !== null &&
  "type" in note &&
  note.type === SESSION_SIGNAL_TYPE &&
  "change" in note &&
  isSessionChange(note.change)
    ? note.change
    : UNKNOWN_SESSION_CHANGE;

const openChannel = (): BroadcastChannel | null =>
  typeof BroadcastChannel === "undefined"
    ? null
    : Result.try(() => new BroadcastChannel(SESSION_CHANNEL_NAME)).unwrapOr(
        null,
      );

/** Tells the browser's other tabs what happened to their session. */
export const signalSessionChange = (
  change: SessionChange,
  tabId = TAB_ID,
): void => {
  const signal: SessionSignal = {
    type: SESSION_SIGNAL_TYPE,
    change,
    sender: tabId,
    nonce: createRandomValue(),
  };
  const channel = openChannel();
  if (channel !== null) {
    // A channel between tabs of one origin: it takes no target origin.
    const post = channel.postMessage.bind(channel);
    Result.try(() => {
      post(signal);
    }).unwrapOr(undefined);
    channel.close();
    return;
  }
  // Without channels, a changed entry reaches the other tabs as a storage
  // event; the nonce makes every note a change.
  const storage = deviceStorage("local");
  Result.try(() => {
    storage.setItem(SESSION_SIGNAL_KEY, JSON.stringify(signal));
  }).unwrapOr(undefined);
};

/**
 * Calls `onSignal` for each note another tab sends, readable or not; a tab's
 * own notes are ignored. Returns the unsubscribe.
 */
export const listenForSessionChange = (
  onSignal: (change: HeardSessionChange) => void,
  tabId = TAB_ID,
) => {
  const receive = (note: unknown) => {
    if (!isSentBy(note, tabId)) {
      onSignal(changeIn(note));
    }
  };
  const channel = openChannel();
  if (channel !== null) {
    const onMessage = (event: MessageEvent<unknown>) => {
      receive(event.data);
    };
    channel.addEventListener("message", onMessage);
    return () => {
      channel.removeEventListener("message", onMessage);
      channel.close();
    };
  }
  if (typeof window === "undefined") {
    return () => undefined;
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SESSION_SIGNAL_KEY || event.newValue === null) {
      return;
    }
    const newValue = event.newValue;
    receive(Result.try((): unknown => JSON.parse(newValue)).unwrapOr(null));
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
  };
};
