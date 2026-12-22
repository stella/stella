import { Result } from "better-result";

/** Whether alerts can reach this phone, whatever other phones do. */
type PhonePush =
  /** The system has not said yet. */
  | "checking"
  /** This build carries no push. */
  | "unsupported"
  /** The person has not allowed notifications on this phone. */
  | "not-allowed"
  | "allowed";

/** This phone's own push state, read again whenever it may have changed. */
export const createPhonePushStore = (
  /** Asks the system without prompting; null in a build without push. */
  readAllowed: (() => Promise<boolean>) | null,
) => {
  let state: PhonePush = readAllowed === null ? "unsupported" : "checking";
  let latest = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: (): PhonePush => state,
    refresh: async (): Promise<void> => {
      if (readAllowed === null) {
        return;
      }
      latest += 1;
      const sent = latest;
      const allowed = await Result.tryPromise(readAllowed);
      // A failed read keeps the last answer; an older one never replaces it.
      if (allowed.isErr() || sent !== latest) {
        return;
      }
      state = allowed.value ? "allowed" : "not-allowed";
      for (const listener of listeners) {
        listener();
      }
    },
  };
};

export type PhonePushStore = ReturnType<typeof createPhonePushStore>;

type PushSettings = {
  /** What to tell the person about push on this phone. */
  readonly guidance: "unsupported" | "not-allowed" | null;
  readonly switches: "open" | "closed";
};

/**
 * What the push column shows. The guidance is about this phone alone. The
 * switches set what every phone of the person receives, as on the web, so
 * they stay open while any phone can: this one or another registered one.
 */
export const pushSettings = ({
  accountHasPhone,
  phone,
}: {
  readonly accountHasPhone: boolean;
  readonly phone: PhonePush;
}): PushSettings => ({
  guidance: phone === "unsupported" || phone === "not-allowed" ? phone : null,
  switches: accountHasPhone || phone === "allowed" ? "open" : "closed",
});
