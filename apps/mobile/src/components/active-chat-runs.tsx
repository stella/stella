import { createContext, use, useRef, useState } from "react";

import { panic, Result } from "better-result";
import { fetch as streamingFetch } from "expo/fetch";
import { AppState } from "react-native";

import {
  REALTIME_EVENT_TYPE,
  RESOURCE_TYPE,
  USER_EVENT_READ,
  USER_EVENT_READS,
} from "@stll/api-contract";
import type { UserEventRead, UserRealtimeEvent } from "@stll/api-contract";
import { sleep } from "@stll/concurrency/sleep";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useChanged } from "@/components/changes";
import { isAborted } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { reconnectDelay, refusesForGood } from "@/state/chat-recovery";
import { listActiveChatRuns } from "@/state/chat-runs";
import type { ActiveChatRun, ActiveRunsState } from "@/state/chat-runs";
import { queueRunBanners } from "@/state/run-banners";
import type { RunBanner } from "@/state/run-banners";
import { readUserEvents, WAKE_CONNECT_TIMEOUT_MS } from "@/state/user-events";

type ActiveChatRuns = {
  readonly runs: ActiveRunsState;
  /** Reads the runs again now, for pull to refresh and a retry. */
  readonly reread: () => void;
  /** News the reads brought, oldest first, one banner per chat at most. */
  readonly banners: readonly RunBanner[];
  /** Puts away this banner if it has not already been replaced. */
  readonly dismissBanner: (banner: RunBanner) => void;
};

const ActiveChatRunsContext = createContext<ActiveChatRuns | null>(null);

/**
 * The one reader of the person's unfinished chat runs, above the tabs, so
 * the chats list and the run banners share one event stream and one read
 * per change, whichever tab is open. Signed out, it reads nothing.
 */
export const ActiveChatRunsProvider = ({
  children,
}: React.PropsWithChildren) => {
  const { state } = useSession();
  const runs = useRunsStream(
    state.status === "signed-in" ? state.source : undefined,
  );
  return <ActiveChatRunsContext value={runs}>{children}</ActiveChatRunsContext>;
};

export const useActiveChatRuns = (): ActiveChatRuns =>
  use(ActiveChatRunsContext) ??
  panic("useActiveChatRuns needs an ActiveChatRunsProvider above it");

/** What one sign-in has read of its runs. */
type Reading = {
  readonly source: AccessTokenSource | undefined;
  readonly runs: ActiveRunsState;
  /** The runs the next read is compared with; none means it only sets them. */
  readonly baseline: readonly ActiveChatRun[] | undefined;
  readonly banners: readonly RunBanner[];
};

const LOADING: ActiveRunsState = { status: "loading" };
const NO_BANNERS: readonly RunBanner[] = [];

const unread = (source: AccessTokenSource | undefined): Reading => ({
  banners: NO_BANNERS,
  baseline: undefined,
  runs: LOADING,
  source,
});

/**
 * The person's unfinished chat runs, kept fresh without polling: read each
 * time their event stream opens (once anyway if it cannot), and again
 * whenever it says the runs changed; what else an event makes it read
 * again, the chats lists among them, is the contract's USER_EVENT_READS.
 * The stream closes while the app is in the background and reopens when it
 * returns. Each read is compared with the one before for banners; the first read after the app returns from
 * the background only sets what later reads are compared with, so what
 * happened meanwhile is left to the chats list and push. What was read
 * belongs to the sign-in that read it: another sign-in, or none, starts
 * from nothing, so a read still on its way never shows under the next one.
 */
const useRunsStream = (
  source: AccessTokenSource | undefined,
): ActiveChatRuns => {
  const { end } = useSession();
  const changed = useChanged();
  const [stored, setReading] = useState(() => unread(source));
  const reading = stored.source === source ? stored : unread(source);
  /** Changes what this sign-in has read, from scratch if it read nothing yet. */
  const update = (change: (current: Reading) => Reading) => {
    setReading((current) =>
      change(current.source === source ? current : unread(source)),
    );
  };
  // Each read is numbered; only the newest one's answer is shown.
  const reads = useRef(0);

  const read = async () => {
    if (source === undefined) {
      return;
    }
    reads.current += 1;
    const asked = reads.current;
    const result = await listActiveChatRuns({ fetch, source });
    if (asked !== reads.current) {
      return;
    }
    if (Result.isOk(result)) {
      const next = result.value;
      update(({ banners, baseline }) => ({
        banners: queueRunBanners({ next, previous: baseline, queue: banners }),
        baseline: next,
        runs: { status: "loaded", runs: next },
        source,
      }));
      return;
    }
    if (result.error._tag === "SignedOutError") {
      end(source);
      return;
    }
    const { error } = result;
    update(({ banners, baseline }) => ({
      banners,
      baseline,
      runs: { status: "failed", error },
      source,
    }));
  };
  const reread = () => {
    void read();
  };
  const dismissBanner = (dismissed: RunBanner) => {
    setReading((current) =>
      current.source === source && current.banners.includes(dismissed)
        ? {
            ...current,
            banners: current.banners.filter((banner) => banner !== dismissed),
          }
        : current,
    );
  };
  const forgetBaseline = useLatestCallback(() => {
    reads.current += 1;
    update(({ runs }) => ({
      banners: NO_BANNERS,
      baseline: undefined,
      runs,
      source,
    }));
  });

  const readsAgain = {
    [USER_EVENT_READ.ACTIVE_CHAT_RUNS]: reread,
    [USER_EVENT_READ.CHAT_THREADS]: () => {
      changed("chats");
    },
    // The app hears of notifications through push.
    [USER_EVENT_READ.NOTIFICATIONS]: () => undefined,
    // Read by an open chat's own background count, not by this list.
    [USER_EVENT_READ.CHAT_BACKGROUND_TASKS]: () => undefined,
    // An open chat reads its queue again.
    [USER_EVENT_READ.CHAT_QUEUES]: () => {
      changed("chatQueues");
    },
    // Of what only the person reads, the app shows their chats' reminders.
    [USER_EVENT_READ.RESOURCES]: (event) => {
      if (
        event.type === REALTIME_EVENT_TYPE.USER_RESOURCE_SET_UPDATED &&
        event.resourceType === RESOURCE_TYPE.CHAT_THREAD
      ) {
        changed("chatReminders");
      }
    },
    [USER_EVENT_READ.TIMERS]: () => {
      changed("timers");
    },
  } satisfies Record<UserEventRead, (event: UserRealtimeEvent) => void>;
  const onEvent = useLatestCallback((event: UserRealtimeEvent) => {
    for (const stale of USER_EVENT_READS[event.type]) {
      readsAgain[stale](event);
    }
  });
  const onResync = useLatestCallback(reread);
  const onReopen = useLatestCallback(() => {
    changed("chats");
    changed("chatReminders");
    changed("timers");
  });
  const signOut = useLatestCallback((refused: AccessTokenSource) => {
    end(refused);
  });

  useExternalSyncEffect(() => {
    if (source === undefined) {
      return undefined;
    }
    let connection: AbortController | null = null;
    // Whether this sign-in has asked for the runs at all yet.
    const asked = { runs: false };
    // Whether its stream has opened before: chats marked while it was
    // closed sent events no one heard, so a later open reads them again.
    const stream = { opened: false };
    const resync = () => {
      asked.runs = true;
      onResync();
    };
    // Every open reads the runs: events sent while no stream was open are
    // lost, and the first open is this sign-in's first read.
    const attempt = async (signal: AbortSignal, waking: boolean) => {
      let heard = false;
      const ended = await readUserEvents({
        connectTimeoutMs: waking ? WAKE_CONNECT_TIMEOUT_MS : undefined,
        fetch: streamingFetch,
        onEvent: (event) => {
          onEvent(event);
        },
        onOpen: () => {
          heard = true;
          resync();
          if (stream.opened) {
            onReopen();
          }
          stream.opened = true;
        },
        signal,
        source,
      });
      return { ended, heard };
    };
    const follow = async (signal: AbortSignal, wakingFirst: boolean) => {
      let failures = 0;
      let waking = wakingFirst;
      while (!isAborted(signal)) {
        const { ended, heard } = await attempt(signal, waking);
        if (isAborted(signal)) {
          return;
        }
        waking = false;
        // A stream that never opens still owes the sign-in one read.
        if (!asked.runs) {
          resync();
        }
        failures = heard ? 0 : failures;
        if (Result.isError(ended)) {
          if (ended.error._tag === "SignedOutError") {
            signOut(source);
            return;
          }
          if (refusesForGood(ended.error)) {
            return;
          }
          failures += 1;
        }
        const delay = reconnectDelay(failures);
        const waited = await Result.tryPromise(
          async () => await sleep(delay, { signal }),
        );
        if (Result.isError(waited)) {
          return;
        }
      }
    };
    const connect = (waking: boolean) => {
      const controller = new AbortController();
      connection = controller;
      void follow(controller.signal, waking);
    };

    if (AppState.currentState !== "background") {
      connect(false);
    }
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && connection === null) {
        connect(true);
      } else if (state === "background") {
        connection?.abort();
        connection = null;
        forgetBaseline();
      }
    });
    return () => {
      reads.current += 1;
      subscription.remove();
      connection?.abort();
    };
  }, [source, onEvent, onReopen, forgetBaseline, signOut, onResync]);

  return {
    banners: reading.banners,
    dismissBanner,
    reread,
    runs: reading.runs,
  };
};
