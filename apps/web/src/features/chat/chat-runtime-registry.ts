import { useSyncExternalStore } from "react";

import { QueryObserver } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { pendingLocalRunQuestionOf } from "@stll/api-contract/chat-local-run-request";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/chat-run-target";
import { isOwnKey } from "@stll/api-contract/own-key";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import { maxOf } from "@stll/collections";

import {
  chatDraftDocPlainText,
  chatDraftTextContent,
} from "@/components/chat/chat-draft-text";
import {
  isChatTurnInFlight,
  openMemberWaitKeys,
} from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { clearChatConsultForThreadId } from "@/features/chat/chat-consult-store";
import { keepChatMessageRows } from "@/features/chat/chat-message-row-keys";
import {
  getChatRuntimeContextKind,
  matchesAnyChatThreadQueryKey,
  parseChatThreadQueryKey,
} from "@/features/chat/chat-query-contract";
import { CHAT_SURFACE_PRESENCE } from "@/features/chat/chat-surface-presence";
import type { ChatSurfacePresence } from "@/features/chat/chat-surface-presence";
import {
  chatThreadSharesOptions,
  isCoworkedChat,
} from "@/features/chat/thread-shares/thread-shares-options";
import { getAnalytics } from "@/lib/analytics/provider";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";
import { getChatThreadKey, matchesChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { emitDevCanaryError } from "@/lib/dev-canary";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { declareQueriesInUse } from "@/lib/workspaces/queries-in-use";
import { LifecycleRegistry } from "@/stores/lifecycle-registry";

import { isClassifiedRunError } from "./chat-provider-diagnostic";
import type { ChatSurfaceContext, ChatThreadKey } from "./chat-query-contract";
import {
  ACTIVE_DOCUMENT_SEND_FIELD,
  chatRuntimeMessageWriter,
  createChatRuntime,
  hasChatErrorCode,
  resetChatRequestStateForTests,
} from "./chat-runtime";
import type {
  ApprovalCeilingSource,
  ChatContextUse,
  ChatRouteHandoff,
  ChatRuntime,
  ChatSendFailure,
} from "./chat-runtime";
import {
  chatContextCapabilityFingerprint,
  chatThreadOptions,
  invalidateChatThread,
  invalidateChatThreadLists,
  localRunnersOptions,
  nextChatThreadTick,
  readCachedChatThread,
} from "./queries";
import type { ChatThreadFetched, ChatThreadTick } from "./queries";

/**
 * Durable identity of the THREAD a registry entry streams into: org +
 * scope (+ workspaceId for workspace scope) + threadId, and nothing
 * else. Deliberately excludes `allowMissingThread`, `contextKind`, and
 * the transport version — those vary per SURFACE (they are query-cache
 * concerns), while a live stream belongs to the thread itself: the
 * cross-fingerprint busy reattach and the rebuild-time cleanup of
 * superseded entries must see every entry for the thread regardless of
 * which surface's query key it was registered under. JSON-encoded so
 * user-controlled ids cannot collide with a separator.
 */
const chatThreadIdentity = ({
  activeOrganizationId,
  key,
}: {
  activeOrganizationId: string;
  key: ChatThreadKey;
}): string =>
  key.scope === "global"
    ? JSON.stringify([activeOrganizationId, key.scope, key.threadId])
    : JSON.stringify([
        activeOrganizationId,
        key.scope,
        key.workspaceId,
        key.threadId,
      ]);

/**
 * Server-authoritative freshness signal a runtime was seeded with,
 * remembered alongside its registry entry so a later acquire can tell
 * whether the incoming pure-data fetch carries anything the runtime was
 * not BUILT from. The message id and activity timestamp detect appended or
 * replayed turns; `threadRevision` detects in-place changes to an existing
 * message, such as an approval resolved by another client.
 *
 * INVARIANT: frozen across ordinary stream progress. That staleness is
 * what drives replacement: after a turn finishes, `onFinish` only
 * invalidates the pure-data query (it does NOT evict — see the registry
 * docs for the race that eviction caused); until the refetch lands,
 * acquire compares the stale cached data against this equally stale
 * build-time seed → equal → reattach, and the runtime keeps showing the
 * finished turn it holds internally. Once the refetch lands, the fresh
 * data's signal diverges from this frozen seed → idle rebuild from
 * server-authoritative messages.
 *
 * The sole exception is an authoritative refresh the runtime is kept
 * across (see `acknowledgesRefresh`): one that confirms what it already has
 * open for the member (an approval, a question; see `openMemberWaitKeys`),
 * or one that does not hold the message it could not send. That
 * acknowledgement advances every alias of the runtime to the refreshed
 * thread's seed, so answering the wait (or sending the message again)
 * cannot rebuild from that now-stale transcript before the turn's own
 * refetch lands. Updating the seed from stream progress itself would break
 * the normal divergence detection above.
 */
type ChatRuntimeSeedSignal = {
  lastActivityAt: string | null;
  lastMessageId: string | null;
  threadRevision: string | null;
};

type ChatRuntimeSurface = {
  /** The surface on the page: what a new or queued message describes. */
  shown: ChatSurfaceContext;
  /** What the turn in flight or waiting goes on with (`showSurface`). */
  turn: ChatSurfaceContext;
};

type ChatRuntimeRegistryEntry = {
  activeOrganizationId: string;
  threadId: ChatThreadId;
  runtime: ChatRuntime;
  surface: ChatRuntimeSurface;
  seed: { current: ChatThreadFetched; queryClient: QueryClient };
  /**
   * Stringified query key of the pure-data query this entry belongs to.
   * The registry key is this string PLUS the context-capability
   * fingerprint, so one query key can own several entries; the GC sweep
   * in `installChatRuntimeCleanup` uses this field to find all of them
   * (and ONLY them — a removed query must not sweep entries registered
   * under a sibling query key for the same thread).
   */
  queryKeyString: string;
  /**
   * Durable thread identity (see `chatThreadIdentity`), shared by every
   * entry for the thread across query keys and fingerprints. The busy
   * cross-fingerprint reattach and the rebuild-time cleanup of
   * superseded entries match on this, never on `queryKeyString`.
   */
  threadIdentity: string;
};

const toChatRuntimeSeedSignal = (
  data: ChatThreadFetched,
): ChatRuntimeSeedSignal => ({
  lastActivityAt: data.lastActivityAt,
  lastMessageId: data.messages.at(-1)?.id ?? null,
  threadRevision: data.threadRevision,
});

const seedSignalsEqual = (
  left: ChatRuntimeSeedSignal,
  right: ChatRuntimeSeedSignal,
): boolean =>
  left.lastActivityAt === right.lastActivityAt &&
  left.lastMessageId === right.lastMessageId &&
  left.threadRevision === right.threadRevision;

/**
 * The latest point each runtime is known to hold the thread as stored: the
 * read it was built from, each new pause, and each stored state shown
 * without rebuilding it (`showSavedChatMessages`, `showReadChatMessages`,
 * `showStoredChatThread`). Nothing else replaces a runtime's messages: the
 * writer is the registry's alone (`chatRuntimeMessageWriter`).
 */
const runtimesKnownAt = new WeakMap<ChatRuntime, ChatThreadTick>();

/** The runtime holds the thread as stored at `at`, or later. */
const learnedAt = (runtime: ChatRuntime, at: ChatThreadTick): void => {
  const known = runtimesKnownAt.get(runtime);
  if (known === undefined || at > known) {
    runtimesKnownAt.set(runtime, at);
  }
};

/**
 * The latest point at which each runtime took on messages a thread read set
 * out before would not account for: the read it was built from, each change
 * a running turn made, and each message read from the server since.
 */
const runtimesShownAt = new WeakMap<ChatRuntime, ChatThreadTick>();

/** The runtime took on messages at `at` that an earlier read may not cover. */
const showedAt = (runtime: ChatRuntime, at: ChatThreadTick): void => {
  const shown = runtimesShownAt.get(runtime);
  if (shown === undefined || at > shown) {
    runtimesShownAt.set(runtime, at);
  }
};

const shownAt = (runtime: ChatRuntime): ChatThreadTick =>
  runtimesShownAt.get(runtime) ??
  panic("A registered chat runtime has no shown thread read");

const knownAt = (runtime: ChatRuntime): ChatThreadTick =>
  runtimesKnownAt.get(runtime) ??
  panic("A registered chat runtime has no known thread read");

const returningTurn = (
  entry: ChatRuntimeRegistryEntry,
  data: ChatThreadFetched,
) =>
  hasChatErrorCode(entry.runtime.getSnapshot().error, PAGE_MEMBER_CHANGED_CODE)
    ? data.activeTurnId
    : null;

const shownBeforeRejoin = (
  entry: ChatRuntimeRegistryEntry,
  data: ChatThreadFetched,
) => {
  const turn = returningTurn(entry, data);
  return turn === null
    ? undefined
    : chatRuntimeMessageWriter(entry.runtime).shownForTurn(turn);
};

/**
 * Whether a thread read tells `entry`'s runtime something it does not hold:
 * it differs from the read the runtime was built from (the seed) and did not
 * set out before the runtime last learned of the thread. A read that set out
 * before that may lack what the runtime shows, so it never rebuilds or
 * replaces it, and the seed never moves to it; the next read decides.
 */
const isNewerThreadRead = ({
  data,
  entry,
  seed,
}: {
  data: ChatThreadFetched;
  entry: ChatRuntimeRegistryEntry;
  seed: ChatRuntimeSeedSignal;
}): boolean =>
  data.readAt >= knownAt(entry.runtime) &&
  (!seedSignalsEqual(toChatRuntimeSeedSignal(entry.seed.current), seed) ||
    // The turn can still be running without a single change to its transcript.
    returningTurn(entry, data) !== null);

/**
 * What the stored thread still has open for the member, under the keys a
 * runtime's own wait reads as: the awaited parts of its latest answer, and
 * the question its run still waits on (`pendingLocalRunQuestionOf`).
 */
const storedMemberWaitKeys = (
  messages: readonly PersistedChatMessage[],
): readonly string[] =>
  openMemberWaitKeys({
    localRunQuestion: pendingLocalRunQuestionOf(messages.at(-1)?.metadata),
    messages,
  });

const CHAT_RUNTIME_RECONCILE_DISPOSITION = {
  idle: "idle",
  replaceStaleMemberWait: "replace-stale-member-wait",
  retainInFlight: "retain-in-flight",
  retainMemberWait: "retain-member-wait",
} as const;

type ChatRuntimeReconcileDisposition =
  (typeof CHAT_RUNTIME_RECONCILE_DISPOSITION)[keyof typeof CHAT_RUNTIME_RECONCILE_DISPOSITION];

/**
 * Whether the disposition keeps the runtime across a thread read that
 * differs from the one it was built on, acknowledging that read: the seed
 * moves to it. A runtime in flight is kept without acknowledging anything.
 */
const acknowledgesRefresh = (
  disposition: ChatRuntimeReconcileDisposition,
): boolean => {
  switch (disposition) {
    case CHAT_RUNTIME_RECONCILE_DISPOSITION.retainMemberWait:
      return true;
    case CHAT_RUNTIME_RECONCILE_DISPOSITION.idle:
    case CHAT_RUNTIME_RECONCILE_DISPOSITION.replaceStaleMemberWait:
    case CHAT_RUNTIME_RECONCILE_DISPOSITION.retainInFlight:
      return false;
    default:
      disposition satisfies never;
      return panic("Unhandled chat runtime reconcile disposition");
  }
};

/**
 * Whether a runtime has live work in flight that a rebuild would kill:
 * an active stream (`status` submitted/streaming, `isLoading` covers a
 * locally-pending optimistic send whose response has not started yet),
 * a server-side generation session (`sessionGenerating`), or a running
 * tool call awaiting its result in the latest assistant turn (which
 * `status` alone does not cover — between tool hops the client is
 * technically "ready").
 */
const hasInFlightChatRuntimeWork = (runtime: ChatRuntime): boolean => {
  const snapshot = runtime.getSnapshot();
  const turnInFlight = isChatTurnInFlight({
    messages: snapshot.messages,
    status: snapshot.status,
    turnAbandoned: snapshot.turnAbandoned,
  });
  // A terminal runtime wins over any stale transport signal. In particular,
  // TanStack preserves a partial tool part (and may still report a generation
  // session) after RUN_ERROR, but that turn will never resume.
  if (snapshot.status === "error" || snapshot.turnAbandoned) {
    return false;
  }

  return snapshot.isLoading || snapshot.sessionGenerating || turnInFlight;
};

/**
 * What a thread read does to a runtime that has no work in flight. One thing
 * on the page exists nowhere else and is kept for: something open for the
 * member (`openMemberWaitKeys`). Rebuilding would drop what they entered into
 * the open card and read the paused turn from the server again. It is kept
 * while the stored thread still holds everything it waits on, or has not
 * been read since the wait began; a refreshed thread that no longer holds it
 * (answered on another device, stopped) replaces the stale wait.
 */
const getChatRuntimeReconcileDisposition = ({
  data,
  hasAuthoritativeRefresh,
  runtime,
}: {
  data: ChatThreadFetched;
  hasAuthoritativeRefresh: boolean;
  runtime: ChatRuntime;
}): ChatRuntimeReconcileDisposition => {
  if (hasInFlightChatRuntimeWork(runtime)) {
    return CHAT_RUNTIME_RECONCILE_DISPOSITION.retainInFlight;
  }

  const { localRunQuestion, messages } = runtime.getSnapshot();
  const openKeys = openMemberWaitKeys({ localRunQuestion, messages });
  if (openKeys.length === 0) {
    return CHAT_RUNTIME_RECONCILE_DISPOSITION.idle;
  }

  const storedKeys = new Set(storedMemberWaitKeys(data.messages));
  if (openKeys.every((key) => storedKeys.has(key))) {
    return CHAT_RUNTIME_RECONCILE_DISPOSITION.retainMemberWait;
  }

  return hasAuthoritativeRefresh
    ? CHAT_RUNTIME_RECONCILE_DISPOSITION.replaceStaleMemberWait
    : CHAT_RUNTIME_RECONCILE_DISPOSITION.retainMemberWait;
};

/**
 * Live `ChatRuntime` instances, keyed by cache identity (see
 * `chatThreadCacheKey`) PLUS context-capability fingerprint (see
 * `chatContextCapabilityFingerprint`). A runtime is built lazily, from
 * whichever caller's live context getters are on hand the first time its
 * key is resolved, and then reused:
 *   - across a component unmount/remount (thread revisit within the pure
 *     data query's `gcTime`) so an in-flight stream stays attached — see
 *     `useChatThreadRuntime`;
 *   - across the `/chat` landing page's route-handoff send, which calls
 *     `acquireChatRuntime` directly (no mounted component yet) to start
 *     the stream before navigating; the destination route's first render
 *     resolves the same key (identical capability set) and reattaches
 *     instead of building a second, competing runtime;
 *   - across SURFACES while a stream is live: a busy runtime is
 *     reattached even from a different capability fingerprint or query
 *     key (moving a chat between the inspector and the main page
 *     mid-stream) — see `findBusyChatRuntimeEntryForThread` and the
 *     alias mechanism in `acquireChatRuntime`.
 *
 * A hit is NOT unconditional: when the runtime is idle and the incoming
 * pure-data fetch carries a signal that diverges from the entry's frozen
 * build-time seed, the entry is rebuilt from the current caller's live
 * getters and fresh messages — see `acquireChatRuntime`. That one rule
 * covers both refresh paths:
 *   - a background refetch (window-refocus staleness, cross-tab/device
 *     invalidation) picked up messages the runtime never saw;
 *   - this runtime's own finished turn: `onFinish` only INVALIDATES the
 *     pure-data query — it must not evict, because the component
 *     re-renders from the runtime's final stream updates BEFORE the
 *     refetch lands, and an evicted entry would make that render's
 *     acquire (still holding pre-send cached data) rebuild from stale
 *     messages, wiping the just-finished turn off the screen until (or
 *     unless) the refetch wins. With the entry left in place, that
 *     interim acquire sees stale-data-equals-stale-seed → reattach, and
 *     the post-refetch acquire sees the divergence → rebuild from
 *     server-authoritative messages with the mounted caller's getters.
 *
 * Entries are swept when TanStack garbage-collects the matching
 * pure-data query (see `installChatRuntimeCleanup`) so a thread opened
 * once and never revisited doesn't hold its runtime — and every message
 * it ever streamed — in memory indefinitely.
 */
const chatRuntimeRegistry = new LifecycleRegistry<
  string,
  ChatRuntimeRegistryEntry
>();

/**
 * A runtime as a page holds it from the render that acquired it. It carries
 * only what has to stay on that runtime, never what a member's action does:
 * - `leave`: the page lets go of the runtime it held (unmount, navigation);
 * - `takeRouteHandoff`: the send this runtime was started with, taken once
 *   and settled on it (`settleRouteHandoff`): it streams that send, so it is
 *   busy and no thread read replaces it before the send is settled;
 * - `browserGate` and `reportedUnknownActivityTypes`: values the render
 *   hands to the view.
 * The page reads what it shows through `useHeldChatSnapshot`, and every
 * action reaches the runtime through `currentChatRuntime` when it acts. A
 * thread read can replace an idle runtime while an action awaits, so an
 * action on the held one would run where the page no longer shows it.
 */
export type HeldChatRuntime = Pick<
  ChatRuntime,
  "browserGate" | "leave" | "reportedUnknownActivityTypes" | "takeRouteHandoff"
>;

/** Each runtime the registry built, and the registry key it was built under:
 *  the surface whose later runtime takes over once it is replaced. */
const builtRuntimes = new WeakMap<
  HeldChatRuntime,
  {
    key: string;
    /** What `useChatThreadAnonymization` says of its thread when plain, held
     *  so that every read of the store returns the same value. */
    plain: Extract<ChatThreadAnonymization, { status: "plain" }>;
    runtime: ChatRuntime;
  }
>();

const builtRuntimeOf = (held: HeldChatRuntime) =>
  builtRuntimes.get(held) ??
  panic("A chat runtime reached the page without the registry building it");

/**
 * The runtime that now stands for `held` on the surface it was built for. A
 * member's action can outlive the render it began in: the page waits on the
 * AI's availability, a model being picked, the draft or a write before it
 * acts, and a thread read landing meanwhile rebuilds the idle runtime
 * (priority 4 in `acquireChatRuntime`). The page then shows the rebuilt
 * runtime, so an action on the one it replaced would run where no one sees
 * it, and the registry, which no longer holds that runtime, could never
 * reattach it. A runtime the registry still holds stands for itself.
 */
export const currentChatRuntime = (held: HeldChatRuntime): ChatRuntime => {
  const { key, runtime } = builtRuntimeOf(held);
  for (const entry of chatRuntimeRegistry.values()) {
    if (entry.runtime === runtime) {
      return runtime;
    }
  }
  return chatRuntimeRegistry.get(key)?.runtime ?? runtime;
};

/** What the held runtime shows, read for the render that holds it. */
export const useHeldChatSnapshot = (
  held: HeldChatRuntime,
): ReturnType<ChatRuntime["getSnapshot"]> => {
  const { runtime } = builtRuntimeOf(held);
  return useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
    runtime.getSnapshot,
  );
};

/**
 * Whether the messages a chat shows may hold values withheld from a model.
 * `unknown` until the server's word on the thread covers all of them. A plain
 * chat names its thread: the server decides the same question again for
 * whatever leaves an answer, and it needs to know which chat to look at.
 */
export type ChatThreadAnonymization =
  | { status: "plain"; threadId: SafeId<"chatThread"> }
  | { status: "anonymized" }
  | { status: "unknown" };

const ANONYMIZED_CHAT_THREAD = {
  status: "anonymized",
} as const satisfies ChatThreadAnonymization;
const UNKNOWN_CHAT_THREAD = {
  status: "unknown",
} as const satisfies ChatThreadAnonymization;

/**
 * The thread's own record decides, never the messages: a finished answer
 * shows its restored values before the page learns which ones they are. A
 * read vouches only for what the page showed when it set out, so from the
 * start of a turn until a later read lands (or if none does) the answer is
 * `unknown`.
 */
export const useChatThreadAnonymization = (
  held: HeldChatRuntime,
  data: ChatThreadFetched,
): ChatThreadAnonymization => {
  const { plain, runtime } = builtRuntimeOf(held);
  // Read through the store: a turn moves the runtime's point without giving
  // the page a new runtime or a new read.
  const read = (): ChatThreadAnonymization => {
    if (data.usedAnonymization) {
      return ANONYMIZED_CHAT_THREAD;
    }
    return data.threadExists && data.readAt >= shownAt(runtime)
      ? plain
      : UNKNOWN_CHAT_THREAD;
  };
  return useSyncExternalStore(runtime.subscribe, read, read);
};

/** How each registered runtime reads its thread as the server stores it:
 *  the thread query it was built from, read again. */
const storedThreadReaders = new WeakMap<
  ChatRuntime,
  () => Promise<ChatThreadFetched>
>();

/**
 * Put the thread back on `runtime`'s page as the server stores it, after a
 * request the server did not accept. The thread query is read again, so the
 * registry reconciles against the same stored history the page then shows:
 * an unchanged history keeps this runtime, a changed one rebuilds from it.
 * When the stored thread cannot be read (the request failed, or the runtime
 * was built with no thread query to read), the page goes back to
 * `fallback`, the messages it showed before the request, but not as stored
 * history: the request's error stays on the page, since the server may have
 * changed the thread after all, and the thread query reloads it later.
 */
export const showStoredChatThread = async (
  runtime: ChatRuntime,
  fallback: PersistedChatMessage[],
): Promise<void> => {
  const read = storedThreadReaders.get(runtime);
  const stored = read === undefined ? undefined : await Result.tryPromise(read);
  const writer = chatRuntimeMessageWriter(runtime);
  if (stored === undefined || Result.isError(stored)) {
    writer.show(fallback);
    return;
  }
  showedAt(runtime, stored.value.readAt);
  writer.showStored(stored.value.messages);
  learnedAt(runtime, stored.value.readAt);
};

/**
 * Show on `runtime` what a write the server stored changed, when the page
 * shows it without reading the thread again (a draft saved to a matter). A
 * thread read that set out before this may not hold the write, so it never
 * rebuilds this runtime from what it read (`isNewerThreadRead`); a read that
 * sets out later does.
 */
export const showSavedChatMessages = (
  runtime: ChatRuntime,
  messages: PersistedChatMessage[],
): void => {
  chatRuntimeMessageWriter(runtime).show(messages);
  learnedAt(runtime, nextChatThreadTick());
};

/**
 * Show on `runtime` messages the page read from the server outside a thread
 * read, by a request that set out at `readAt` (`nextChatThreadTick`, taken
 * before the request): an answer read again after its edit. A thread read
 * that set out before that request may hold an older version, so it never
 * rebuilds this runtime from what it read.
 */
export const showReadChatMessages = (
  runtime: ChatRuntime,
  messages: PersistedChatMessage[],
  readAt: ChatThreadTick,
): void => {
  showedAt(runtime, readAt);
  chatRuntimeMessageWriter(runtime).show(messages);
  learnedAt(runtime, readAt);
};

/**
 * Show `older`, a page of the thread's history before what `runtime` shows,
 * above its messages. It tells nothing about the thread's current state: no
 * thread read holds an older page, and a rebuild from any newer read starts
 * paging again from the latest one. So it leaves the runtime's known point as
 * it was, and a newer thread read still rebuilds it.
 */
export const showOlderChatMessages = (
  runtime: ChatRuntime,
  older: PersistedChatMessage[],
): void => {
  chatRuntimeMessageWriter(runtime).show([
    ...older,
    ...runtime.getSnapshot().messages,
  ]);
};

/**
 * Show messages the page derived from what `runtime` shows and the server
 * does not store: the transcript rewound before a replay, a draft the page
 * gave up settling. They are nothing a thread read could hold, so they leave
 * the runtime's known point as it was; the turn that follows them, or the
 * next thread read, puts the stored thread back.
 */
export const showLocalChatMessages = (
  runtime: ChatRuntime,
  derive: (shown: PersistedChatMessage[]) => PersistedChatMessage[],
): void => {
  chatRuntimeMessageWriter(runtime).show(
    derive(runtime.getSnapshot().messages),
  );
};

/**
 * What became of a new chat's first message, which the page sent before it
 * moved to the chat (`startRouteHandoffMessage`): `sent` once the server took
 * its turn or queued the message, or stored it before the request failed;
 * `refused` when
 * the server refused it before storing anything. The chat then shows as the
 * server stores it, without the message, which goes back to the composer.
 */
export const settleRouteHandoff = async (
  held: HeldChatRuntime,
  { accepted, message }: ChatRouteHandoff,
  { readQueue }: { readQueue: () => Promise<void> },
): Promise<{ type: "sent" } | ({ type: "refused" } & ChatSendFailure)> => {
  // The runtime the send was handed to, never a later one (see
  // `HeldChatRuntime`).
  const { runtime } = builtRuntimeOf(held);
  const acceptance = await accepted;
  if (acceptance.status === "accepted") {
    return { type: "sent" };
  }
  if (acceptance.status === "queued") {
    // The queue first: the message is on screen throughout.
    await readQueue();
    await showStoredChatThread(runtime, []);
    return { type: "sent" };
  }
  await showStoredChatThread(runtime, []);
  return runtime.getSnapshot().messages.some((shown) => shown.id === message.id)
    ? { type: "sent" }
    : {
        type: "refused",
        error: acceptance.error,
        undelivered:
          acceptance.status === "failed" ? acceptance.undelivered : "not_sent",
      };
};

// Aliases share the seed holder. Only a read accepted by the registry
// advances it, never a stream update or a read ignored during a turn.
const advanceAcknowledgedSeed = (
  entry: ChatRuntimeRegistryEntry,
  data: ChatThreadFetched,
): void => {
  if (
    data.readAt >= entry.seed.current.readAt &&
    data.readAt >= knownAt(entry.runtime)
  ) {
    entry.seed.current = data;
  }
};

// A delayed render can be the first acquire under another capability set.
// Reuse only the accepted server read, never the idle surface's getters.
// The last registry entry's eviction releases the read with it.
const latestThreadRead = (
  threadIdentity: string,
  queryClient: QueryClient,
  incoming: ChatThreadFetched,
): ChatThreadFetched => {
  let latest = incoming;
  for (const entry of chatRuntimeRegistry.values()) {
    if (
      entry.threadIdentity === threadIdentity &&
      entry.seed.queryClient === queryClient &&
      entry.seed.current.readAt > latest.readAt
    ) {
      latest = entry.seed.current;
    }
  }
  return latest;
};

/**
 * Registry key: query-key string + capability fingerprint. IDLE entries
 * never cross capability sets even when they share a pure-data cache
 * entry; BUSY entries do — see `findBusyChatRuntimeEntryForThread`.
 */
const toChatRuntimeRegistryKey = (
  queryKeyString: string,
  context: ChatSurfaceContext,
): string => `${queryKeyString}#${chatContextCapabilityFingerprint(context)}`;

/**
 * BUSYNESS OVERRIDES CAPABILITY SPLITTING. The fingerprint keeps idle
 * runtimes from crossing capability sets because what matters there is
 * the NEXT send: it must be configured by the acquiring surface's own
 * getters. A busy runtime is different — its in-flight turn was already
 * configured by the surface that started it and goes on from there, while
 * later messages describe the reattached one (`showSurface`), and NOT
 * reattaching would hide a live stream: moving a chat between surfaces
 * mid-stream (inspector "move to main"/"move to side") lands on a
 * surface whose fingerprint differs (the inspector always passes
 * `getActiveDecision`; the page does not), and an exact-fingerprint
 * lookup alone would miss the streaming runtime and rebuild from stale
 * data. Once the turn finishes, `onFinish` invalidates, the refetch
 * diverges the seed, and the idle reconcile rebuilds under the
 * acquiring surface's own fingerprint with its own getters — capability
 * purity is restored at exactly the moment it matters again.
 *
 * Matched on THREAD identity, not query key: the query key embeds
 * `contextKind` (and `allowMissingThread`), so a surface whose context
 * selects another kind (an open file, a draft, an external document)
 * registers under that kind's query key while the main page acquires
 * the same thread under the "plain" one — a query-key-scoped scan would
 * miss that live stream entirely.
 *
 * Sends are serialized per thread in the UI, so two busy entries for
 * one thread should not occur; if state ever degrades to that, the
 * first entry in Map insertion order wins, deterministically.
 */
const findBusyChatRuntimeEntryForThread = ({
  data,
  seed,
  threadIdentity,
}: {
  data: ChatThreadFetched;
  seed: ChatRuntimeSeedSignal;
  threadIdentity: string;
}): ChatRuntimeRegistryEntry | undefined => {
  for (const entry of chatRuntimeRegistry.values()) {
    if (entry.threadIdentity !== threadIdentity) {
      continue;
    }
    const hasAuthoritativeRefresh = isNewerThreadRead({ data, entry, seed });
    const disposition = getChatRuntimeReconcileDisposition({
      data,
      hasAuthoritativeRefresh,
      runtime: entry.runtime,
    });
    if (
      disposition !== CHAT_RUNTIME_RECONCILE_DISPOSITION.retainInFlight &&
      !acknowledgesRefresh(disposition)
    ) {
      continue;
    }
    if (acknowledgesRefresh(disposition)) {
      advanceAcknowledgedSeed(entry, data);
    }
    return entry;
  }
  return undefined;
};

/** Whether a message of the chat is on its way or its turn still runs here. */
export const isChatSendUnderway = (threadId: string): boolean =>
  [...chatRuntimeRegistry.values()].some(
    (entry) =>
      entry.threadId === threadId && hasInFlightChatRuntimeWork(entry.runtime),
  );

const isChatThreadQueryKey = (queryKey: unknown): boolean =>
  Array.isArray(queryKey) &&
  queryKey.at(0) === "chat" &&
  queryKey.at(2) === "thread";

const chatRuntimeCleanupInstalledClients = new WeakSet<QueryClient>();

/**
 * Wire `chatRuntimeRegistry` eviction to the query cache's own GC.
 * Idempotent per `QueryClient` (mirrors `installPDFDocumentCleanup`);
 * Installed when the first runtime is acquired, before an entry is registered.
 */
const installChatRuntimeCleanup = (queryClient: QueryClient): void => {
  if (chatRuntimeCleanupInstalledClients.has(queryClient)) {
    return;
  }
  chatRuntimeCleanupInstalledClients.add(queryClient);
  declareQueriesInUse(queryClient, ({ queryKey }) => {
    if (!isChatThreadQueryKey(queryKey)) {
      return false;
    }
    const queryKeyString = JSON.stringify(queryKey);
    return [...chatRuntimeRegistry.values()].some(
      (entry) =>
        entry.queryKeyString === queryKeyString &&
        hasInFlightChatRuntimeWork(entry.runtime),
    );
  });

  queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "removed" ||
      !isChatThreadQueryKey(event.query.queryKey)
    ) {
      return;
    }
    // One query key can own several registry entries (one per context
    // capability fingerprint), so sweep by the entry's recorded query
    // key rather than deleting a single map key. Deleting during Map
    // iteration is safe per spec.
    const removedKeyString = JSON.stringify(event.query.queryKey);
    for (const [registryKey, entry] of chatRuntimeRegistry) {
      if (entry.queryKeyString === removedKeyString) {
        chatRuntimeRegistry.delete(registryKey);
        chatRuntimeRebuildTimes.delete(entry.threadIdentity);
      }
    }
  });
};

// Dev-only rebuild-churn canary. A priority-4 rebuild is expected a handful
// of times around a turn boundary (one per surface per authoritative
// refetch). A rebuild on every render — the registry failing to converge —
// swaps the store identity under `useSyncExternalStore` each pass and
// presents in the field as an unattributed render storm. Counting rebuilds
// per thread in a sliding window turns that failure mode into a named
// canary error (which the e2e `browserErrors` fixture escalates to a CI
// failure, like the render-storm canary). Entries evict with the thread's
// runtime entries in `installChatRuntimeCleanup`.
const CHAT_RUNTIME_REBUILD_CHURN_WINDOW_MS = 2000;
const CHAT_RUNTIME_REBUILD_CHURN_THRESHOLD = 10;
const chatRuntimeRebuildTimes = new LifecycleRegistry<string, number[]>();

const trackChatRuntimeRebuildChurn = (threadIdentity: string): void => {
  if (!import.meta.env.DEV) {
    return;
  }
  const now = performance.now();
  const previous = chatRuntimeRebuildTimes.get(threadIdentity);
  const recent =
    previous === undefined
      ? []
      : previous.filter(
          (time) => now - time < CHAT_RUNTIME_REBUILD_CHURN_WINDOW_MS,
        );
  recent.push(now);
  chatRuntimeRebuildTimes.set(threadIdentity, recent);
  if (recent.length === CHAT_RUNTIME_REBUILD_CHURN_THRESHOLD) {
    emitDevCanaryError(
      "chat-runtime-churn",
      `rebuilt the chat runtime for thread ${threadIdentity} ` +
        `${String(CHAT_RUNTIME_REBUILD_CHURN_THRESHOLD)} times in ${String(CHAT_RUNTIME_REBUILD_CHURN_WINDOW_MS)}ms. ` +
        "acquireChatRuntime is not converging: each render sees a seed that " +
        "differs from the cached thread data, rebuilds, and re-renders. Compare " +
        "the entry seed against toChatRuntimeSeedSignal(data) at the rebuild site.",
    );
  }
};

type DropSupersededEntriesArgs = {
  data: ChatThreadFetched;
  registryKey: string;
  seed: ChatRuntimeSeedSignal;
  threadIdentity: string;
};

/** Drop the thread's other entries, all idle, that `data` is newer than. */
const dropSupersededEntries = ({
  data,
  registryKey,
  seed,
  threadIdentity,
}: DropSupersededEntriesArgs): void => {
  for (const [staleKey, entry] of chatRuntimeRegistry) {
    if (
      staleKey !== registryKey &&
      entry.threadIdentity === threadIdentity &&
      isNewerThreadRead({ data, entry, seed })
    ) {
      chatRuntimeRegistry.delete(staleKey);
    }
  }
};

/** Which active documents a surface describes, whatever else it can do. */
const activeDocumentGetters = (context: ChatSurfaceContext): string =>
  chatContextCapabilityFingerprint(context)
    .split(",")
    .filter((name) => isOwnKey(ACTIVE_DOCUMENT_SEND_FIELD, name))
    .join(",");

/**
 * Put `context` on the page for the runtime's later requests, also while a
 * turn is in flight or waits: what was sent is built already. A released
 * surface leaves them to the one that took its place.
 *
 * The turn itself goes on from the new surface only when that describes the
 * same kind of document. A file's chat follows it to its next version, so
 * another file surface on the thread shows the version that replaced the
 * turn's; an edit still waiting names the version it was made for, and the
 * server refuses it on another. A surface without the turn's document (the
 * chat moved to its own page) could not describe it at all.
 */
const showSurface = (
  surface: ChatRuntimeSurface | undefined,
  context: ChatSurfaceContext,
  presence: ChatSurfacePresence,
): void => {
  if (surface === undefined || presence === CHAT_SURFACE_PRESENCE.released) {
    return;
  }
  surface.shown = context;
  if (activeDocumentGetters(surface.turn) === activeDocumentGetters(context)) {
    surface.turn = context;
  }
};

const readSurface = (
  surface: ChatRuntimeSurface,
  use: ChatContextUse,
): ChatSurfaceContext => {
  switch (use) {
    case "continuation":
      return surface.turn;
    case "new-turn":
      surface.turn = surface.shown;
      return surface.shown;
    case "queued":
      return surface.shown;
    default:
      use satisfies never;
      return panic("Unhandled chat context use");
  }
};

export type AcquireChatRuntimeArgs = {
  activeOrganizationId: string;
  context: ChatSurfaceContext;
  /**
   * The pure-data result of the matching `chatThreadOptions` query.
   * Seeds a freshly built runtime (`messages` are already sanitized by
   * the queryFn) and provides the freshness signal for the idle
   * reconcile on a registry hit.
   */
  data: ChatThreadFetched;
  key: ChatThreadKey;
  /** A released surface shows the thread but never configures its next send. */
  presence?: ChatSurfacePresence;
  queryClient: QueryClient;
};

/** The organization's ceiling, as the page last read it. */
const approvalCeilingOf = (
  queryClient: QueryClient,
  activeOrganizationId: string,
): ApprovalCeilingSource => {
  const localRunners = localRunnersOptions(activeOrganizationId);
  const { queryKey: localRunnersKey } = localRunners;
  return {
    read: () => {
      const state = queryClient.getQueryState(localRunnersKey);
      return state?.status === "success" ? state.data?.maxApprovals : undefined;
    },
    subscribe: (onChange) =>
      new QueryObserver(queryClient, localRunners).subscribe(onChange),
  };
};

/**
 * Resolve the live `ChatRuntime` for a thread, building and registering
 * one from `context`'s live getters on a registry miss. See
 * `chatRuntimeRegistry`'s docs for the full reuse/replacement lifecycle.
 *
 * Reattach priority, reconciled against `data`'s freshness signal:
 *   1. Runtime with in-flight work under the caller's exact registry key:
 *      returned regardless of signal. Never replace mid-stream —
 *      this is what keeps an in-flight chat alive across navigation, and
 *      what makes the `/chat` route-handoff work: the handoff sender
 *      registers the runtime and starts the stream BEFORE navigating, so
 *      the destination page's acquire (identical fingerprint) lands here
 *      and reattaches instead of rebuilding.
 *      A runtime the member has something open on (an approval, a
 *      question; see `openMemberWaitKeys`) is retained while the query still
 *      carries its pre-send seed, or when a refreshed transcript still holds
 *      everything it waits on. A refreshed mismatch replaces stale local
 *      state.
 * *   2. Runtime with in-flight work under ANY other registry key for the
 *      same THREAD
 *      (any fingerprint, any query key — the inspector's active-skill
 *      surface and the main page's plain surface use different query
 *      keys for one thread): returned regardless of signal — see
 *      `findBusyChatRuntimeEntryForThread` (in-flight work overrides
 *      capability splitting). Checked BEFORE the idle exact reattach so
 *      a stale idle entry left under the acquiring surface's own key can
 *      never shadow a live stream running under a foreign one. The
 *      reattach also records an ALIAS entry under the ACQUIRER's
 *      registry key — same runtime object, the source entry's seed — so
 *      that after the stream finishes but before the refetch lands, the
 *      acquirer's stale-data render takes the idle seed-equal exact hit
 *      (priority 3) instead of missing and rebuilding from pre-send
 *      messages (the finding-1 race, reintroduced through this path
 *      without the alias). Idempotent across renders: once the alias
 *      exists, subsequent busy renders resolve it at priority 1.
 *   3. Idle exact-key runtime, signal equal to the entry's build-time
 *      seed: returned as-is. This covers a plain revisit AND the window
 *      between a turn's `onFinish` (which only invalidates) and its
 *      refetch landing: cached data is still pre-send, the frozen seed
 *      is too, so the runtime — which holds the finished turn
 *      internally — is kept and the transcript never flickers back.
 *      A read that set out before the runtime last learned of the thread
 *      (`isNewerThreadRead`: a stored write shown on it since) is kept the
 *      same way, whatever its signal: it may lack that write.
 *   4. Rebuild: the refetch (or a cross-tab/device background refetch)
 *      delivered messages the exact-key runtime was not built from, and set
 *      out after the runtime last learned of the thread, or no entry
 *      exists. Build from the CURRENT caller's live getters and
 *      fresh sanitized messages (the pre-registry design rebuilt on
 *      every queryFn run; this is the idle-only equivalent). This is
 *      also forced when an authoritative transcript resolves what the
 *      member had open in place, without changing the tail message id or
 *      timestamp.
 *      Rebuild is also the moment a busy-reattached foreign runtime — or a
 *      route-handoff runtime — sheds its originating surface's getters
 *      in favour of the mounted caller's. Superseded same-thread entries
 *      (idle, diverged seed — finished streams whose data has been
 *      refetched, including both a busy-reattach's SOURCE entry and any
 *      ALIAS of it under other keys) are explicitly deleted here so one
 *      thread does not accumulate a dead entry per fingerprint;
 *      seed-equal entries are kept — they belong to a concurrently
 *      mounted surface built from the same fresh data.
 */
export const acquireChatRuntime = ({
  activeOrganizationId,
  context,
  data: incoming,
  key,
  presence = CHAT_SURFACE_PRESENCE.shown,
  queryClient,
}: AcquireChatRuntimeArgs): ChatRuntime => {
  installChatRuntimeCleanup(queryClient);
  const { queryKey: threadQueryKey } = chatThreadOptions({
    activeOrganizationId,
    context,
    key,
  });
  const queryKeyString = JSON.stringify(threadQueryKey);
  const registryKey = toChatRuntimeRegistryKey(queryKeyString, context);
  const threadIdentity = chatThreadIdentity({ activeOrganizationId, key });
  const data = latestThreadRead(threadIdentity, queryClient, incoming);
  const seed = toChatRuntimeSeedSignal(data);
  const existing = chatRuntimeRegistry.get(registryKey);
  showSurface(existing?.surface, context, presence);
  const existingRefreshed =
    existing !== undefined &&
    isNewerThreadRead({ data, entry: existing, seed });
  const existingDisposition =
    existing === undefined
      ? null
      : getChatRuntimeReconcileDisposition({
          data,
          hasAuthoritativeRefresh: existingRefreshed,
          runtime: existing.runtime,
        });
  // Priority 1: busy runtime under the exact registry key.
  if (
    existing !== undefined &&
    existingDisposition === CHAT_RUNTIME_RECONCILE_DISPOSITION.retainInFlight
  ) {
    return existing.runtime;
  }
  if (
    existing !== undefined &&
    existingDisposition !== null &&
    acknowledgesRefresh(existingDisposition)
  ) {
    advanceAcknowledgedSeed(existing, data);
    return existing.runtime;
  }
  // Priority 2: busy runtime under any other registry key for this
  // thread. Record an alias under the acquirer's key (same runtime, the
  // source's seed) so the post-finish stale render reattaches via the
  // seed-equal exact hit instead of rebuilding from pre-send messages.
  // Overwrites a stale idle exact entry on purpose: the user is looking
  // at the streaming runtime now, so a later seed-equal hit must return
  // it, not the pre-stream leftover.
  const busyEntry = findBusyChatRuntimeEntryForThread({
    data,
    seed,
    threadIdentity,
  });
  if (busyEntry !== undefined) {
    showSurface(busyEntry.surface, context, presence);
    chatRuntimeRegistry.set(registryKey, {
      activeOrganizationId,
      threadId: key.threadId,
      runtime: busyEntry.runtime,
      surface: busyEntry.surface,
      seed: busyEntry.seed,
      queryKeyString,
      threadIdentity,
    });
    return busyEntry.runtime;
  }
  // Priority 3: idle exact-key reattach on a read that tells the runtime
  // nothing newer: an unchanged signal, or a read older than what it shows.
  if (
    existing !== undefined &&
    existingDisposition !==
      CHAT_RUNTIME_RECONCILE_DISPOSITION.replaceStaleMemberWait &&
    !existingRefreshed
  ) {
    // A handoff can keep the same runtime and transcript while the mounted
    // editor, file field and preferences change together for the next turn.
    advanceAcknowledgedSeed(existing, data);
    existing.surface.turn = existing.surface.shown;
    return existing.runtime;
  }
  // Priority 4: rebuild. Every entry for this thread is idle here (the
  // busy scan above found none), so drop superseded same-thread entries —
  // idle, diverged seed — before registering the replacement; the `set`
  // at the end replaces the exact-key entry atomically.
  trackChatRuntimeRebuildChurn(threadIdentity);
  // Read before the superseded entries go: the replacement counts on from
  // the turns the page already started on the thread, and keeps the rows its
  // messages took, on any surface.
  const threadRuntimes = Array.from(chatRuntimeRegistry.values()).flatMap(
    (entry) => (entry.threadIdentity === threadIdentity ? [entry.runtime] : []),
  );
  const turnsStarted = maxOf([
    0,
    ...threadRuntimes.map((replaced) => replaced.getSnapshot().turnsStarted),
  ]);
  dropSupersededEntries({ data, registryKey, seed, threadIdentity });

  const refreshPersistedThread = () => {
    detached(
      Promise.all([
        invalidateChatThread({ queryClient, threadRef: key }),
        invalidateChatThreadLists({
          queryClient,
          workspaceId: key.scope === "workspace" ? key.workspaceId : undefined,
        }),
      ]),
      "chat-queries.invalidate-chat-thread",
    );
  };
  const { queryKey: localRunnersKey } =
    localRunnersOptions(activeOrganizationId);
  const latestRead = () => {
    const cached = queryClient.getQueryData(threadQueryKey);
    return cached !== undefined && cached.readAt >= data.readAt ? cached : data;
  };
  const { queryKey: sharesKey } = chatThreadSharesOptions({
    activeOrganizationId,
    threadRef: key,
  });
  const shown = existing?.surface.shown ?? context;
  const surface = { shown, turn: shown };
  const runtime = createChatRuntime({
    activeTurnId: data.activeTurnId,
    activeTurnSteering: data.activeTurnSteering,
    activeTurnApprovals: data.activeTurnApprovals,
    context: (use) => readSurface(surface, use),
    initialMessages: data.messages,
    shownBeforeRejoin:
      existing?.seed.queryClient === queryClient
        ? shownBeforeRejoin(existing, data)
        : undefined,
    key,
    onError: (error) => {
      if (hasChatErrorCode(error, PAGE_MEMBER_CHANGED_CODE)) {
        // Only a read begun after this refusal can confirm the page is back.
        learnedAt(runtime, nextChatThreadTick());
      }
      if (hasChatErrorCode(error, CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit)) {
        // The ceiling was lowered since it was read; the menu shows it.
        detached(
          queryClient.invalidateQueries({ queryKey: localRunnersKey }),
          "chat-queries.invalidate-approval-ceiling",
        );
      }
      if (!isClassifiedRunError(error)) {
        getAnalytics().captureError(error, {
          fingerprintKey: "acquireChatRuntime:failure",
          scope: {
            type: "handler",
            handlerId: `chat-runtime.${key.scope}.${getChatRuntimeContextKind(context)}`,
          },
        });
      }
      // The runtime then reloads the thread (`reloadThread`), as stored with
      // the failed turn's outcome.
    },
    onMemberWait: () => {
      // A read begun before the pause, even mid-stream, cannot establish
      // that another device has already answered this request.
      learnedAt(runtime, nextChatThreadTick());
    },
    onFinish: () => {
      // Invalidate only — do NOT evict the registry entry here. The
      // component re-renders from the runtime's final stream updates
      // before this invalidation's refetch lands; with the entry gone
      // that render's acquire would be a registry MISS against still
      // stale cached data and would rebuild from pre-send messages,
      // wiping the finished turn until the refetch wins (or forever if
      // it fails). Kept in place, the entry reattaches seed-equal until
      // the refetch lands, then the idle reconcile replaces it.
      refreshPersistedThread();
    },
    onTurnActivity: () => {
      showedAt(runtime, nextChatThreadTick());
    },
    reloadThread: refreshPersistedThread,
    approvalCeiling: approvalCeilingOf(queryClient, activeOrganizationId),
    isCoworked: () =>
      isCoworkedChat({
        access: latestRead().access,
        shares: queryClient.getQueryData(sharesKey),
      }),
    // The cached read holds it: a pick writes it there once it is stored
    // (`applyChatModelChange`), without a read that would rebuild the runtime.
    threadRunTarget: {
      read: () => latestRead().runTarget,
      keep: (runTarget) => {
        queryClient.setQueryData(
          threadQueryKey,
          (cached) => cached && { ...cached, runTarget },
        );
      },
    },
    turnsStarted,
  });
  keepChatMessageRows({ replaced: threadRuntimes, session: runtime });
  storedThreadReaders.set(
    runtime,
    async () =>
      await readUnlessOffline(
        async () =>
          await queryClient.query({
            ...chatThreadOptions({ activeOrganizationId, context, key }),
            staleTime: 0,
          }),
      ),
  );
  builtRuntimes.set(runtime, {
    key: registryKey,
    plain: {
      status: "plain",
      threadId: toSafeId<"chatThread">(key.threadId),
    },
    runtime,
  });
  learnedAt(runtime, data.readAt);
  showedAt(runtime, data.readAt);
  chatRuntimeRegistry.set(registryKey, {
    activeOrganizationId,
    threadId: key.threadId,
    runtime,
    surface,
    seed: { current: data, queryClient },
    queryKeyString,
    threadIdentity,
  });
  return runtime;
};

/**
 * Evict every server-fetched query cache entry for `threadId` in
 * `activeOrganizationId` (main thread reads and all sibling thread reads in
 * `CHAT_KEY_SCOPE`), optionally keeping an observed main-thread query whose
 * data already says the chat is gone. Leaves local
 * drafts, attachments, and consult state untouched.
 */
export const evictChatThreadServerQueries = ({
  activeOrganizationId,
  keepObservedEndedMainQuery,
  queryClient,
  threadId,
}: {
  activeOrganizationId: string;
  keepObservedEndedMainQuery: boolean;
  queryClient: QueryClient;
  threadId: ChatThreadId;
}): void => {
  const cache = queryClient.getQueryCache();
  for (const query of cache.getAll()) {
    const key = query.queryKey;
    if (!matchesAnyChatThreadQueryKey(key, activeOrganizationId, threadId)) {
      continue;
    }
    if (
      keepObservedEndedMainQuery &&
      parseChatThreadQueryKey(key, activeOrganizationId) !== null &&
      query.getObserversCount() > 0
    ) {
      const entry = readCachedChatThread(query, activeOrganizationId);
      if (
        entry !== null &&
        !entry.data.threadExists &&
        entry.data.messages.length === 0
      ) {
        continue;
      }
    }
    cache.remove(query);
  }
};

/**
 * End a chat the member can no longer open on this device across all scopes:
 * abort and remove any active or idle runtime (including an in-flight stream),
 * clear pending consult state, strip mention chips and references to stored
 * files from any unsent drafts while preserving the person's own plain text
 * and the files they attached from their computer, and evict every cached
 * server read for that thread.
 */
export const endChatThreadOnDevice = ({
  activeOrganizationId,
  keepMainQuery,
  queryClient,
  threadRef,
}: {
  activeOrganizationId: string;
  keepMainQuery: boolean;
  queryClient: QueryClient;
  threadRef: ChatThreadRef;
}): void => {
  const threadId = threadRef.threadId;
  chatRuntimeRebuildTimes.delete(
    chatThreadIdentity({ activeOrganizationId, key: threadRef }),
  );
  for (const [registryKey, entry] of chatRuntimeRegistry) {
    if (
      entry.activeOrganizationId === activeOrganizationId &&
      entry.threadId === threadId
    ) {
      entry.runtime.leave();
      chatRuntimeRegistry.delete(registryKey);
      chatRuntimeRebuildTimes.delete(entry.threadIdentity);
    }
  }

  clearChatConsultForThreadId(threadId);
  const draftStore = useChatDraftStore.getState();
  const draftKeys = new Set([
    getChatThreadKey(threadRef),
    ...Object.keys(draftStore.draftsByThreadKey).filter((key) =>
      matchesChatThreadKey(key, threadId),
    ),
  ]);
  for (const draftKey of draftKeys) {
    draftStore.dropDraftMatters(draftKey);
    draftStore.dropDraftPlace(draftKey);
    const draft = draftStore.getDraft(draftKey);
    if (draft === null) {
      continue;
    }
    const plainText = chatDraftDocPlainText(draft.doc);
    const files = draft.attachments.filter(({ type }) => type === "file");
    if (plainText.length > 0 || files.length > 0) {
      draftStore.setDraft(draftKey, {
        attachments: files,
        doc: {
          type: "doc",
          content: [
            { type: "paragraph", content: chatDraftTextContent(plainText) },
          ],
        },
        updatedAt: draft.updatedAt,
      });
    } else {
      draftStore.clearDraft(draftKey);
    }
  }

  evictChatThreadServerQueries({
    activeOrganizationId,
    keepObservedEndedMainQuery: keepMainQuery,
    queryClient,
    threadId,
  });
};

/**
 * Test-only escape hatch. The module-level caches are intentionally
 * not cleared automatically; this helper resets them between unit
 * tests so each one starts hermetically.
 */
export const __resetChatRequestStateForTests = (): void => {
  resetChatRequestStateForTests();
  chatRuntimeRegistry.clear();
};
