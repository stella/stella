import { Result } from "better-result";

/** What the system says about alerts on this phone. */
export type PushPermission =
  /** The person has not decided, so the system's question can still open. */
  | "undecided"
  /** Turned off, and only the system settings can turn it on. */
  | "not-allowed"
  | "allowed";

/** Whether alerts can reach this phone, whatever other phones do. */
type PhonePush =
  | PushPermission
  /** The system has not said yet. */
  | "checking"
  /** This build carries no push. */
  | "unsupported";

type PhonePushSystem = {
  /** Reads the permission; never opens the system's question. */
  readonly read: () => Promise<PushPermission>;
  /** Opens the system's question. */
  readonly ask: () => Promise<PushPermission>;
};

/** This phone's own push state, read again whenever it may have changed. */
export const createPhonePushStore = (
  /** Null in a build without push. */
  system: PhonePushSystem | null,
) => {
  let state: PhonePush = system === null ? "unsupported" : "checking";
  let latest = 0;
  const listeners = new Set<() => void>();
  const update = async (
    answer: () => Promise<PushPermission>,
  ): Promise<void> => {
    latest += 1;
    const sent = latest;
    const permission = await Result.tryPromise(answer);
    // A failed read keeps the last answer; an older one never replaces it.
    if (permission.isErr() || sent !== latest || permission.value === state) {
      return;
    }
    state = permission.value;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: (): PhonePush => state,
    refresh: async (): Promise<void> => {
      if (system !== null) {
        await update(system.read);
      }
    },
    /** The person asked for alerts here, so the system's question may open. */
    turnOn: async (): Promise<void> => {
      if (system !== null) {
        await update(system.ask);
      }
    },
  };
};

export type PhonePushStore = ReturnType<typeof createPhonePushStore>;

type PushSettings = {
  /** What to tell the person about push on this phone. */
  readonly guidance: "unsupported" | "undecided" | "not-allowed" | null;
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
  guidance: phone === "allowed" || phone === "checking" ? null : phone,
  switches: accountHasPhone || phone === "allowed" ? "open" : "closed",
});
