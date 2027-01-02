import { useReducer, useState, useSyncExternalStore } from "react";

import {
  type DataTag,
  hashKey,
  type QueryClient,
  type QueryKey,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result, type UnhandledException } from "better-result";
import { useTranslations } from "use-intl";

import type { ReasoningEffort } from "@stll/ai-catalog";
import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  type ChatCloudStart,
  chatCloudStart,
} from "@stll/api-contract/chat-local-run-state";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  type ChatLastRunOn,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import type { ChatSendIntent } from "@stll/api-contract/chat-send-intent";
import { DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE } from "@stll/api-contract/desktop-runner";
import { useLatestCallback } from "@stll/ui/effects";

import {
  CHAT_RUN_ON_CLOUD_ONLY,
  type ChatRunOn,
  type ComposerModelsMenuProps,
  type StoredChoiceState,
} from "@/components/chat/chat-model-options-menu";
import { effectiveRunTarget } from "@/components/chat/chat-run-target-menu.logic";
import {
  type ModelPersistError,
  writeChatThreadModel,
} from "@/components/chat/chat-thread-model-write";
import {
  type ComposerChoice,
  type ComposerChoiceOwner,
  type ComposerChoiceSuperseded,
  createComposerChoice,
} from "@/components/chat/composer-choice";
import { useEffectiveRunTarget } from "@/components/chat/use-effective-run-target";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  type DesktopLaunchCause,
  needsDesktopLaunch,
} from "@/features/chat/desktop-launch.logic";
import {
  lastRunOnUpdateOf,
  rememberLastRunOn,
} from "@/features/chat/last-run-on";
import { newChatRunTarget } from "@/features/chat/new-chat-target.logic";
import {
  applyChatModelChange,
  localRunnersOptions,
  refreshUnshownChatStarts,
} from "@/features/chat/queries";
import { useDesktopLaunch } from "@/features/chat/use-desktop-launch";
import {
  getChatSendMode,
  useChatAnonymized,
} from "@/lib/chat-anonymized-store";
import {
  type ChatDraftPlace,
  readDraftPlace,
  useChatDraftStore,
} from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import { type QueryView, queryView } from "@/lib/query-view.logic";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";

/** What the thread, or the draft that becomes it, stores about its turns. */
type StoredChatModels = {
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  runTarget: ChatRunTarget;
  /** Whether that is the chat's own, or where the server starts it. */
  runTargetSource: ChatRunTargetSource;
  /** The member's last choice, which that start was decided on. */
  lastRunOn?: ChatLastRunOn | null | undefined;
};

/** How long a send waits for the read of where its chat starts. */
const START_READ_WAIT_MS = 10_000;

/**
 * The read of the stored choice: a `QueryView`, or the data a surface that
 * suspends on the read holds.
 */
type StoredChatModelsView =
  | Exclude<QueryView<StoredChatModels, Error>, { type: "items" }>
  | { type: "items"; items: StoredChatModels };

type ComposerRunOn = "choice" | "choice_from_cloud" | "cloud_only";

type HoldRead = (queryClient: QueryClient) => () => void;

type UseChatComposerModelsOptions = {
  activeOrganizationId: string;
  threadRef: ChatThreadRef;
  stored: StoredChatModelsView;
  /** The cache entry `stored` was read from; every stored write lands there. */
  queryKey: DataTag<QueryKey, StoredChatModels, Error>;
  /** Holds that entry while a send waits on it (`holdQueryRead`). */
  holdRead: HoldRead;
  /**
   * `cloud_only` for a surface whose turns need tools only stella's own
   * models drive in this page (the file chat's review queue): its menu offers
   * no Run on, and its turns run on stella whatever the thread stores.
   * `choice_from_cloud` for a chat beside a saved document: it offers Run on,
   * and until the chat has a place of its own it starts on stella, whatever
   * the server would start another chat on.
   */
  runOn?: ComposerRunOn;
};

export type ChatComposerModels = {
  /** The model menu's props, Run on included. */
  models: ComposerModelsMenuProps;
  /** Where the next turn runs, as the menu shows it; `null` while unread. */
  runTarget: ChatRunTarget | null;
  /**
   * Where the next turn of the chat shown now runs, for a runtime that goes on
   * with the chat its page shows. A send that waited carries what
   * `awaitRunTarget` answered: the page may show another chat by then.
   */
  getRunTarget: () => ChatRunTarget;
  /** Gate a turn on every choice so far being stored; an error was shown. */
  awaitPendingSelection: () => Promise<
    Result<void, ModelPersistError | ComposerChoiceSuperseded>
  >;
  /**
   * Where a message of the chat shown at the call runs, once that chat's
   * first read says where it starts (bounded) and every choice made in it is
   * stored. `isAvailable` says whether a turn can run there; it is asked again
   * when the member picks another place meanwhile. `null` holds the message
   * back, and why was shown. After a failed first read the message only reads
   * it again: the place then shown is the answer, and only the next one goes
   * there.
   */
  awaitRunTarget: (
    isAvailable: (target: ChatRunTarget) => Promise<boolean>,
  ) => Promise<ChatRunTarget | null>;
  /**
   * Opens stella desktop when a send that starts a turn (`intent`, from
   * `chatSendIntent`) runs it on the member's computer and none of their
   * computers is connected; the turn's request then waits for it
   * (`heldForDesktop`). A message steered into or queued behind a running
   * turn never opens it. Call it first in a send handler, before any
   * `await`, so it runs inside the member's click or key press: a browser
   * opens a `stella://` link only then. Before the chat's first read it waits
   * for that read, as the message does, and opens for the place it names.
   */
  openDesktopForSend: (intent: ChatSendIntent) => void;
};

/**
 * Where a chat's turns run while it stores no place of its own. The server
 * decides that in the chat's read (`readNewChatStart`), and the first answer
 * stands: a later read may decide otherwise, but the place shown must be the
 * one the first send carries. It ends when the chat's own choice is stored or
 * a read says the chat now runs somewhere. A pick made after the first read
 * failed stands in for it, unwritten: a write names the model as well, which
 * nobody has read.
 */
type ThreadStart =
  | { type: "undecided" }
  | {
      type: "decided";
      runTarget: ChatRunTarget;
      runTargetSource: ChatRunTargetSource;
      permissions: "initial" | "preserve";
      /** The member's last choice on a computer, to say why it was not taken. */
      remembered: ChatLocalRunTarget | null;
    }
  | { type: "picked"; target: ChatRunTarget }
  | { type: "stored" };

/** One thread's choice owner, and where its turns start. */
type ThreadChoice = {
  owner: ComposerChoiceOwner<ModelPersistError>;
  /** The cache entry its page last read it from. */
  queryKey: UseChatComposerModelsOptions["queryKey"];
  /**
   * Where its turns start, by `read`, the chat as the cache holds it. What
   * shows, picks or sends a place asks here, so all compose on one start; the
   * start kept so far is nobody else's to read.
   */
  startFor: (read: StoredChatModels | undefined) => ThreadStart;
  /** Keeps the start `read` decides, once that is up to date. */
  keepStart: (read: StoredChatModels | undefined) => void;
  /** The wait for the read that decides the start, shared by all who need it. */
  reading: Promise<boolean> | null;
  /** Starts the turns where the member picked, with no choice to store it in. */
  startOn: (target: ChatRunTarget) => void;
};

type StartOptions = { start: ThreadStart; anonymized: boolean };

/** `read`'s outcome, or `timed_out` once a send has waited long enough. */
const withinStartWait = async <T>(
  read: Promise<T>,
): Promise<T | "timed_out"> => {
  const elapsed = Promise.withResolvers<"timed_out">();
  const timer = setTimeout(() => {
    elapsed.resolve("timed_out");
  }, START_READ_WAIT_MS);
  const outcome = await Promise.race([read, elapsed.promise]);
  clearTimeout(timer);
  return outcome;
};

/** The start as decided, read when a send or a pick happens. */
const startOf = ({ start, anonymized }: StartOptions): ChatRunTarget | null => {
  switch (start.type) {
    case "decided":
      return newChatRunTarget({ ...start, anonymized });
    case "picked":
      return start.target;
    case "undecided":
    case "stored":
      return null;
    default:
      start satisfies never;
      return panic("Unknown chat start");
  }
};

const decidedStart = ({
  lastRunOn,
  runTarget,
  runTargetSource,
  permissions,
}: Pick<StoredChatModels, "lastRunOn"> & {
  runTarget: ChatRunTarget;
  runTargetSource: ChatRunTargetSource;
  permissions: "initial" | "preserve";
}): ThreadStart => ({
  type: "decided",
  runTarget,
  runTargetSource,
  permissions,
  remembered:
    lastRunOn?.kind === CHAT_RUN_TARGET_KIND.local
      ? { ...lastRunOn, approvals: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE }
      : null,
});

/** The start once the chat reads as `stored`; settled, it is the same again. */
const startAfterRead = ({
  start,
  stored: { lastRunOn, runTarget, runTargetSource },
}: {
  start: ThreadStart;
  stored: StoredChatModels;
}): ThreadStart => {
  if (start.type === "picked" || start.type === "stored") {
    return start;
  }
  if (runTargetSource === CHAT_RUN_TARGET_SOURCE.chat) {
    return { type: "stored" };
  }
  if (start.type === "decided") {
    return start;
  }
  return decidedStart({
    lastRunOn,
    runTarget,
    runTargetSource,
    permissions: "initial",
  });
};

/** The member's last choice, when the server started the chat in the cloud. */
const passedOverComputer = (start: ThreadStart): ChatLocalRunTarget | null =>
  start.type === "decided" &&
  start.runTarget.kind === CHAT_RUN_TARGET_KIND.cloud
    ? start.remembered
    : null;

type CloudStartOptions = {
  passedOver: ChatLocalRunTarget | null;
  runnersView: QueryView<ChatLocalRunReadiness, Error>;
};

/** Why that choice was not taken; `null` until the computers are read. */
const cloudStartOf = ({
  passedOver,
  runnersView,
}: CloudStartOptions): ChatCloudStart | null => {
  if (passedOver === null) {
    return null;
  }
  switch (runnersView.type) {
    case "items":
      return chatCloudStart(passedOver, runnersView.items);
    case "error":
    case "empty":
      return chatCloudStart(passedOver, "check_failed");
    case "pending":
      return null;
    default:
      runnersView satisfies never;
      return panic("Unknown query view");
  }
};

/** Where turns run by the stored choice, or by the start that stands for it. */
const storedTargetOf = (
  options: StartOptions,
  stored: StoredChatModels | undefined,
): ChatRunTarget =>
  startOf(options) ?? stored?.runTarget ?? CHAT_CLOUD_RUN_TARGET;

const choiceOf = (
  stored: StoredChatModels,
  options: StartOptions,
): ComposerChoice => ({
  model: stored.model,
  reasoningEffort: stored.reasoningEffort,
  runTarget: storedTargetOf(options, stored),
});

/**
 * Where the next turn runs, before the organization's ceiling: the member's
 * newest pick, else the stored choice. The chips and a send both ask here, so
 * a turn never runs anywhere but where the composer says.
 */
const targetOf = (
  {
    owner,
    ...options
  }: StartOptions & { owner: ComposerChoiceOwner<ModelPersistError> },
  stored: StoredChatModels | undefined,
): ChatRunTarget =>
  owner.desired()?.runTarget ?? storedTargetOf(options, stored);

const permissionsFor = (start: ThreadStart, desired: ComposerChoice | null) =>
  desired === null && start.type === "decided" ? start.permissions : "preserve";

/** Whether that place is known, rather than the cloud standing in for it. */
const isPlaceRead = ({
  desired,
  start,
  stored,
}: {
  desired: ComposerChoice | null;
  start: ThreadStart;
  stored: StoredChatModels | undefined;
}): boolean =>
  desired !== null ||
  stored !== undefined ||
  start.type === "decided" ||
  start.type === "picked";

type StoredChoiceShownOptions = {
  queryClient: QueryClient;
  queryKey: DataTag<QueryKey, StoredChatModels, Error>;
  startFor: ThreadChoice["startFor"];
  threadRef: ChatThreadRef;
};

/** The stored choice as the composer shows it; `null` before its first read. */
const storedChoiceShown = ({
  queryClient,
  queryKey,
  startFor,
  threadRef,
}: StoredChoiceShownOptions): ComposerChoice | null => {
  const read = queryClient.getQueryData(queryKey);
  return read === undefined
    ? null
    : choiceOf(read, {
        start: startFor(read),
        anonymized: getChatSendMode(threadRef) === CHAT_SEND_MODE.anonymized,
      });
};

type CreateThreadChoiceOptions = Pick<
  UseChatComposerModelsOptions,
  "queryKey" | "threadRef"
> & {
  runOn: ComposerRunOn;
  failed: (error: ModelPersistError | ComposerChoiceSuperseded) => void;
  queryClient: QueryClient;
};

/** A choice still being stored lands in the chat it was made in. */
const createThreadChoice = ({
  failed,
  queryClient,
  queryKey,
  runOn,
  threadRef,
}: CreateThreadChoiceOptions): ThreadChoice => {
  let kept: ThreadStart = { type: "undecided" };
  const threadKey = getChatThreadKey(threadRef);
  const { dropDraftPlace } = useChatDraftStore.getState();
  const startFor: ThreadChoice["startFor"] = (read) =>
    startAsRead({
      place: readDraftPlace(threadKey),
      read,
      runOn,
      start: kept,
    });
  const created: ThreadChoice = {
    owner: createComposerChoice<ModelPersistError>({
      write: async (choice) => await writeChatThreadModel(threadRef, choice),
      stored: (choice) => {
        kept = { type: "stored" };
        dropDraftPlace(threadKey);
        applyChatModelChange({
          ...choice,
          queryClient,
          queryKey: created.queryKey,
          threadId: toSafeId<"chatThread">(threadRef.threadId),
        });
      },
      refetch: async () =>
        await Result.tryPromise({
          try: async () => {
            await readUnlessOffline(
              async () =>
                await queryClient.refetchQueries(
                  { queryKey: created.queryKey, exact: true },
                  { throwOnError: true },
                ),
            );
          },
          catch: (cause) =>
            new ClientOperationError({
              action: "chat.readStoredChoice",
              cause,
              message: "The chat's stored choice could not be read",
            }),
        }),
      failed,
      shown: () => storedChoiceShown({ ...created, queryClient, threadRef }),
    }),
    queryKey,
    startFor,
    keepStart: (read) => {
      kept = startFor(read);
    },
    reading: null,
    startOn: (target) => {
      kept = { type: "picked", target };
      dropDraftPlace(threadKey);
    },
  };
  return created;
};

/**
 * The start as the chat reads now, where it has a place to choose. Until the
 * chat stores one, it is the `place` its first message was sent to.
 */
const startAsRead = ({
  place,
  read,
  runOn,
  start,
}: {
  place: ChatDraftPlace | undefined;
  read: StoredChatModels | undefined;
  runOn: ComposerRunOn;
  start: ThreadStart;
}): ThreadStart => {
  if (runOn === "cloud_only") {
    return start;
  }
  if (
    place !== undefined &&
    read?.runTargetSource !== CHAT_RUN_TARGET_SOURCE.chat
  ) {
    return decidedStart({ ...place, permissions: "preserve" });
  }
  if (read === undefined) {
    return start;
  }
  return startAfterRead({
    start,
    stored:
      runOn === "choice_from_cloud" &&
      read.runTargetSource !== CHAT_RUN_TARGET_SOURCE.chat
        ? {
            ...read,
            runTarget: CHAT_CLOUD_RUN_TARGET,
            runTargetSource: CHAT_RUN_TARGET_SOURCE.available,
            lastRunOn: null,
          }
        : read,
  });
};

type ChatSendWaitOptions = {
  activeOrganizationId: string;
  holdRead: HoldRead;
  queryClient: QueryClient;
  queryKey: DataTag<QueryKey, StoredChatModels, Error>;
  threadRef: ChatThreadRef;
  runOn: ComposerRunOn;
  /** Says that the start could not be read; `null` when it took too long. */
  startUnread: (read: Result<void, UnhandledException> | null) => void;
  thread: ThreadChoice;
};

/**
 * Where one chat's next turn runs, and the wait of a message until that is
 * known and stored. Bound to the chat it is made for, so a wait begun in it
 * never answers for the chat a `/new` meanwhile shows.
 */
const chatSendWait = ({
  activeOrganizationId,
  holdRead,
  queryClient,
  queryKey,
  runOn,
  startUnread,
  thread,
  threadRef,
}: ChatSendWaitOptions) => {
  const { owner } = thread;
  const runners = localRunnersOptions(activeOrganizationId);
  const targetWithLimits = (
    limits: ChatLocalRunReadiness | undefined,
  ): ChatRunTarget => {
    if (runOn === "cloud_only") {
      return CHAT_CLOUD_RUN_TARGET;
    }
    const read = queryClient.getQueryData(queryKey);
    const start = thread.startFor(read);
    const permissions = permissionsFor(start, owner.desired());
    return effectiveRunTarget(
      targetOf(
        {
          owner,
          start,
          anonymized: getChatSendMode(threadRef) === CHAT_SEND_MODE.anonymized,
        },
        read,
      ),
      limits,
      permissions,
    );
  };
  const initialPermissions = () =>
    runOn !== "cloud_only" &&
    permissionsFor(
      thread.startFor(queryClient.getQueryData(queryKey)),
      owner.desired(),
    ) === "initial";
  const readRunTarget = () => {
    const readiness = queryClient.getQueryState(runners.queryKey);
    return targetWithLimits(
      initialPermissions() && readiness?.status === "error"
        ? undefined
        : readiness?.data,
    );
  };
  const isStartKnown = () => {
    const stored = queryClient.getQueryData(queryKey);
    return (
      runOn === "cloud_only" ||
      isPlaceRead({
        desired: owner.desired(),
        start: thread.startFor(stored),
        stored,
      })
    );
  };
  const isStartUnreadable = () =>
    !isStartKnown() && queryClient.getQueryState(queryKey)?.status === "error";
  const readStart = async (): Promise<boolean> => {
    const waited = await withinStartWait(
      Result.tryPromise(async () => {
        // Joins the read under way; a failed one is made again.
        await queryClient.refetchQueries(
          { queryKey, exact: true },
          { cancelRefetch: false, throwOnError: true },
        );
      }),
    );
    if (isStartKnown()) {
      return true;
    }
    startUnread(waited === "timed_out" ? null : waited);
    return false;
  };
  const awaitStart = async (): Promise<boolean> => {
    if (isStartKnown()) {
      return true;
    }
    thread.reading ??= readStart().finally(() => {
      thread.reading = null;
    });
    return await thread.reading;
  };
  const targetForSend = async () => {
    const readiness = queryClient.getQueryState(runners.queryKey);
    if (
      !initialPermissions() ||
      (readiness !== undefined && readiness.status !== "pending")
    ) {
      return readRunTarget();
    }
    // Join the initial limits read even if the composer has since unmounted.
    // Without a result the server's Ask start remains in force.
    const waited = await withinStartWait(
      Result.tryPromise(
        async () => await queryClient.query({ ...runners, retry: false }),
      ),
    );
    return targetWithLimits(
      waited === "timed_out" || Result.isError(waited)
        ? undefined
        : waited.value,
    );
  };
  /** See `ChatComposerModels.awaitRunTarget`. */
  const awaitRunTarget: ChatComposerModels["awaitRunTarget"] = async (
    isAvailable,
  ) => {
    const isUnreadableShown = isStartUnreadable();
    const settle = async (): Promise<ChatRunTarget | null> => {
      if (!(await awaitStart())) {
        return null;
      }
      if (isUnreadableShown) {
        return null;
      }
      if (Result.isError(await owner.settled())) {
        return null;
      }
      const target = await targetForSend();
      if (!(await isAvailable(target))) {
        return null;
      }
      return owner.desired() === null &&
        hashKey([readRunTarget()]) === hashKey([target])
        ? target
        : await settle();
    };
    const release = holdRead(queryClient);
    return await settle().finally(release);
  };
  return {
    awaitRunTarget,
    awaitStart,
    isStartKnown,
    isStartUnreadable,
    readRunTarget,
  };
};

const storedChoiceState = (view: StoredChatModelsView): StoredChoiceState => {
  switch (view.type) {
    case "pending":
    case "empty":
      return { type: "loading" };
    case "error":
      return { type: "failed", view };
    case "items":
      return { type: "ready" };
    default:
      view satisfies never;
      return panic("Unknown query view");
  }
};

/**
 * A chat composer's model and where its turns run, for a new chat's draft
 * and an existing thread alike, owned by one `createComposerChoice`: the
 * menus and a send read the member's newest pick, every write carries the
 * whole choice and lands in the stored choice in order, and a failed write
 * shows the stored choice again. The menus stay disabled until the stored
 * choice is known, so no pick composes on a choice not yet read; when it
 * cannot be read, where turns run can still be picked.
 *
 * A chat that stores no place, on every surface that offers Run on, starts
 * where the server's read says and its first send carries that target; the
 * server prefers the member's last Run on choice, which every change of the
 * place, in any chat, becomes. When that was a computer and the chat starts on stella
 * instead (the computer offline, the agent signed out), the where chip says
 * why.
 */
export const useChatComposerModels = ({
  activeOrganizationId,
  threadRef,
  stored: storedView,
  queryKey,
  holdRead,
  runOn = "choice",
}: UseChatComposerModelsOptions): ChatComposerModels => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const threadId = toSafeId<"chatThread">(threadRef.threadId);
  const stored = storedView.type === "items" ? storedView.items : undefined;
  const failed = useLatestCallback(
    (error: ModelPersistError | ComposerChoiceSuperseded) => {
      notifyUserError(error, t("common.somethingWentWrong"));
    },
  );
  // One owner per thread: a draft rotated by `/new` starts from its own.
  // Created once per thread and kept, as the cache of a pure lookup.
  const [threads] = useState(() => new Map<string, ThreadChoice>());
  const thread =
    threads.get(threadId) ??
    (() => {
      const created = createThreadChoice({
        failed,
        queryClient,
        queryKey,
        runOn,
        threadRef,
      });
      threads.set(threadId, created);
      return created;
    })();
  thread.queryKey = queryKey;
  const start = thread.startFor(stored);
  // A read from before something it depends on changed is on its way again:
  // it is shown until then, and the new one decides.
  if (queryClient.getQueryState(queryKey)?.isInvalidated !== true) {
    thread.keepStart(stored);
  }
  const anonymized = useChatAnonymized(threadRef);
  const passedOver = passedOverComputer(start);
  const runnersView = queryView(
    useQuery({
      ...localRunnersOptions(activeOrganizationId),
      enabled: passedOver !== null,
    }),
  );
  const cloudStart = cloudStartOf({ passedOver, runnersView });
  const { owner } = thread;
  const desired = useSyncExternalStore(owner.subscribe, owner.desired);
  // The start is not state: a pick that decides it renders through this.
  const [, renderStart] = useReducer((renders: number) => renders + 1, 0);
  const shown =
    desired ??
    (stored === undefined
      ? undefined
      : choiceOf(stored, { start, anonymized }));
  // Before the first read the row shows no place, with its menus and model
  // chip pending, and a send waits for that read (`awaitRunTarget`).
  const choiceTarget = useEffectiveRunTarget(
    activeOrganizationId,
    runOn === "cloud_only"
      ? undefined
      : targetOf({ owner, start, anonymized }, stored),
    runOn === "cloud_only" ? "preserve" : permissionsFor(start, desired),
  );
  const placeOfChoice = isPlaceRead({ desired, start, stored })
    ? choiceTarget
    : null;
  const runTarget =
    runOn === "cloud_only" ? CHAT_CLOUD_RUN_TARGET : placeOfChoice;
  const sendWait = chatSendWait({
    activeOrganizationId,
    holdRead,
    queryClient,
    queryKey,
    runOn,
    startUnread: (read) => {
      notifyUserError(
        new ClientOperationError({
          action: "chat.readStart",
          cause: read?.isErr() === true ? read.error : undefined,
          message: "Where the chat starts could not be read",
        }),
        t(
          read === null
            ? "chat.sendErrorTimedOut"
            : "chat.sendErrorConnectionFailed",
        ),
      );
    },
    thread,
    threadRef,
  });
  const getRunTarget = useLatestCallback(sendWait.readRunTarget);
  const awaitRunTarget = useLatestCallback(sendWait.awaitRunTarget);
  const desktop = useDesktopLaunch(activeOrganizationId);
  // Called only inside the member's own pick or send. A turn sent while the
  // launch waits holds its request for it; nothing else awaits it.
  const openDesktopIfOffline = (
    cause: DesktopLaunchCause,
    target: ChatRunTarget,
  ) => {
    if (
      needsDesktopLaunch({
        cause,
        target,
        readiness: queryClient.getQueryData(
          localRunnersOptions(activeOrganizationId).queryKey,
        ),
      })
    ) {
      detached(desktop.launch(), "chat-composer.open-desktop");
    }
  };
  const openDesktopForSend = useLatestCallback((intent: ChatSendIntent) => {
    const open = () => {
      openDesktopIfOffline({ type: "send", intent }, sendWait.readRunTarget());
    };
    if (sendWait.isStartKnown()) {
      open();
      return;
    }
    // The message is held until the member sees the place.
    if (sendWait.isStartUnreadable()) {
      return;
    }
    // Asked before the message's own wait, so it opens ahead of the request.
    detached(
      (async () => {
        if (await sendWait.awaitStart()) {
          open();
        }
      })(),
      "chat-composer.open-desktop",
    );
  });
  const pick = (change: Partial<ComposerChoice>) => {
    const current = queryClient.getQueryData(queryKey);
    if (current !== undefined) {
      // A model write stores the whole choice, including the permission
      // level shown after the organization and computer limits were applied.
      owner.pick(
        {
          model: current.model,
          reasoningEffort: current.reasoningEffort,
          runTarget: getRunTarget(),
        },
        change,
      );
      return;
    }
    if (storedView.type === "error" && change.runTarget !== undefined) {
      thread.startOn(change.runTarget);
      renderStart();
    }
  };
  const select = (target: ChatRunTarget) => {
    const update = lastRunOnUpdateOf({
      shown: sendWait.isStartKnown() ? getRunTarget() : null,
      picked: target,
    });
    if (update !== null) {
      detached(rememberLastRunOn(update), "chat-composer.remember-run-on");
      // A new chat read before this pick, and shown by no composer
      // now, starts from it when it is opened again.
      detached(
        refreshUnshownChatStarts(queryClient, activeOrganizationId),
        "chat-composer.refresh-starts",
      );
    }
    // Picking the member's computer while none is connected
    // opens stella desktop now, so it is ready by the send.
    openDesktopIfOffline({ type: "pick" }, target);
    pick({ runTarget: target });
  };
  const runOnShown = (): ChatRunOn => {
    if (runTarget === null) {
      return { type: "unread", select };
    }
    return runOn === "cloud_only"
      ? CHAT_RUN_ON_CLOUD_ONLY
      : {
          type: "choice",
          selected: runTarget,
          // Said only while the chat shows its start, not a pick.
          startedInCloud: desired === null ? cloudStart : null,
          select,
        };
  };
  return {
    models: {
      activeOrganizationId,
      threadRef,
      state: storedChoiceState(storedView),
      selectedModel: shown?.model ?? null,
      selectedReasoningEffort: shown?.reasoningEffort ?? null,
      selectModel: ({ model, reasoningEffort }) => {
        pick({ model, reasoningEffort });
      },
      runTarget: runOnShown(),
    },
    runTarget,
    getRunTarget,
    awaitPendingSelection: owner.settled,
    awaitRunTarget,
    openDesktopForSend,
  };
};
