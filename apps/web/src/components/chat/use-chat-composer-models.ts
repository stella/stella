import { useReducer, useState, useSyncExternalStore } from "react";

import {
  type DataTag,
  type QueryKey,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ReasoningEffort } from "@stll/ai-catalog";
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
  type ComposerModelsMenuProps,
  type StoredChoiceState,
} from "@/components/chat/chat-model-options-menu";
import {
  type ChatCloudStart,
  chatCloudStart,
  effectiveRunTarget,
} from "@/components/chat/chat-run-target-menu.logic";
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
import { rememberLastRunOn } from "@/features/chat/last-run-on";
import { newChatRunTarget } from "@/features/chat/new-chat-target.logic";
import {
  applyChatModelChange,
  localRunnersOptions,
  removeUnshownDraftStarts,
} from "@/features/chat/queries";
import { useDesktopLaunch } from "@/features/chat/use-desktop-launch";
import { useChatAnonymized } from "@/lib/chat-anonymized-store";
import { detached } from "@/lib/detached";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import { type QueryView, queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";

/** What the thread, or the draft that becomes it, stores about its turns. */
type StoredChatModels = {
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  runTarget?: ChatRunTarget | undefined;
  /** Whether that is the chat's own, or where the server starts it. */
  runTargetSource?: ChatRunTargetSource | undefined;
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

type UseChatComposerModelsOptions = {
  activeOrganizationId: string;
  threadRef: ChatThreadRef;
  stored: StoredChatModelsView;
  /** The cache entry `stored` was read from; every stored write lands there. */
  queryKey: DataTag<QueryKey, StoredChatModels, Error>;
  /**
   * `cloud_only` for a surface whose turns need tools only stella's own
   * models drive in this page (the file chat's review queue): its menu offers
   * no Run on, and its turns run on stella whatever the thread stores.
   */
  runOn?: "choice" | "cloud_only";
};

export type ChatComposerModels = {
  /** The model menu's props, Run on included. */
  models: ComposerModelsMenuProps;
  /** Where the next turn runs, as the menu shows it. */
  runTarget: ChatRunTarget;
  /** Where the next turn runs, read at send time after `awaitPendingSelection`. */
  getRunTarget: () => ChatRunTarget;
  /** Gate a send on every choice so far being stored; an error was shown. */
  awaitPendingSelection: () => Promise<
    Result<void, ModelPersistError | ComposerChoiceSuperseded>
  >;
  /**
   * Gate a send on the first read of the chat, which says where it runs:
   * until then the row shows no more than a default. Bounded; an error was
   * shown, and the message stays in the composer.
   */
  awaitStart: () => Promise<Result<void, ClientOperationError>>;
  /**
   * Opens stella desktop when a send that starts a turn (`intent`, from
   * `chatSendIntent`) runs it on the member's computer and none of their
   * computers is connected; the turn's request then waits for it
   * (`heldForDesktop`). A message steered into or queued behind a running
   * turn never opens it. Call it first in a send handler, before any
   * `await`, so it runs inside the member's click or key press: a browser
   * opens a `stella://` link only then.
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
      /** The member's last choice on a computer, to say why it was not taken. */
      remembered: ChatLocalRunTarget | null;
    }
  | { type: "picked"; target: ChatRunTarget }
  | { type: "stored" };

/** One thread's choice owner, and where its turns start. */
type ThreadChoice = {
  owner: ComposerChoiceOwner<ModelPersistError>;
  start: ThreadStart;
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
  if (runTarget === undefined || runTargetSource === undefined) {
    return { type: "stored" };
  }
  return {
    type: "decided",
    runTarget,
    runTargetSource,
    remembered:
      lastRunOn?.kind === CHAT_RUN_TARGET_KIND.local
        ? { ...lastRunOn, approvals: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE }
        : null,
  };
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
 * server prefers the member's last Run on choice, which every pick, in any
 * chat, becomes. When that was a computer and the chat starts on stella
 * instead (the computer offline, the agent signed out), the where chip says
 * why.
 */
export const useChatComposerModels = ({
  activeOrganizationId,
  threadRef,
  stored: storedView,
  queryKey,
  runOn = "choice",
}: UseChatComposerModelsOptions): ChatComposerModels => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const threadId = toSafeId<"chatThread">(threadRef.threadId);
  const stored = storedView.type === "items" ? storedView.items : undefined;
  // The owner reads these at the time it writes; their identity is stable.
  const write = useLatestCallback(
    async (choice: ComposerChoice) =>
      await writeChatThreadModel(threadRef, choice),
  );
  const applyStored = useLatestCallback((choice: ComposerChoice) => {
    applyChatModelChange({ ...choice, queryClient, queryKey, threadId });
  });
  const refetch = useLatestCallback(async () => {
    await queryClient.refetchQueries({ queryKey, exact: true });
  });
  const failed = useLatestCallback((error: ModelPersistError) => {
    notifyUserError(error, t("common.somethingWentWrong"));
  });
  // One owner per thread: a draft rotated by `/new` starts from its own.
  // Created once per thread and kept, as the cache of a pure lookup.
  const [threads] = useState(() => new Map<string, ThreadChoice>());
  const thread =
    threads.get(threadId) ??
    (() => {
      const created: ThreadChoice = {
        owner: createComposerChoice<ModelPersistError>({
          write,
          stored: (choice) => {
            created.start = { type: "stored" };
            applyStored(choice);
          },
          refetch,
          failed,
        }),
        start: { type: "undecided" },
        startOn: (target) => {
          created.start = { type: "picked", target };
        },
      };
      threads.set(threadId, created);
      return created;
    })();
  // The start as the chat reads now: a send may read the entry before the
  // render that shows it.
  const settledStart = (read: StoredChatModels | undefined): ThreadStart =>
    runOn === "choice" && read !== undefined
      ? startAfterRead({ start: thread.start, stored: read })
      : thread.start;
  thread.start = settledStart(stored);
  const anonymized = useChatAnonymized(threadRef);
  const passedOver = passedOverComputer(thread.start);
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
      : choiceOf(stored, { start: thread.start, anonymized }));
  // Before the first read the row lays out for the cloud with its menus and
  // model chip pending, and a send waits for that read (`awaitStart`).
  const choiceTarget = useEffectiveRunTarget(
    activeOrganizationId,
    runOn === "choice"
      ? targetOf({ owner, start: thread.start, anonymized }, stored)
      : undefined,
  );
  const runTarget = runOn === "choice" ? choiceTarget : CHAT_CLOUD_RUN_TARGET;
  const getRunTarget = useLatestCallback((): ChatRunTarget => {
    if (runOn === "cloud_only") {
      return CHAT_CLOUD_RUN_TARGET;
    }
    const read = queryClient.getQueryData(queryKey);
    return effectiveRunTarget(
      targetOf({ owner, start: settledStart(read), anonymized }, read),
      queryClient.getQueryData(
        localRunnersOptions(activeOrganizationId).queryKey,
      ),
    );
  });
  const awaitStart = useLatestCallback(
    async (): Promise<Result<void, ClientOperationError>> => {
      const isKnown = () =>
        runOn === "cloud_only" ||
        thread.start.type !== "undecided" ||
        queryClient.getQueryData(queryKey) !== undefined;
      if (isKnown()) {
        return Result.ok(undefined);
      }
      const waited = await withinStartWait(
        Result.tryPromise(async () => {
          // Joins the read under way; a failed one is made again.
          await queryClient.refetchQueries(
            { queryKey, exact: true },
            { cancelRefetch: false, throwOnError: true },
          );
        }),
      );
      if (isKnown()) {
        return Result.ok(undefined);
      }
      const timedOut = waited === "timed_out";
      const error = new ClientOperationError({
        action: "chat.readStart",
        cause: timedOut || Result.isOk(waited) ? undefined : waited.error,
        message: "Where the chat starts could not be read",
      });
      notifyUserError(
        error,
        t(
          timedOut
            ? "chat.sendErrorTimedOut"
            : "chat.sendErrorConnectionFailed",
        ),
      );
      return Result.err(error);
    },
  );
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
    openDesktopIfOffline({ type: "send", intent }, getRunTarget());
  });
  const pick = (change: Partial<ComposerChoice>) => {
    const current = queryClient.getQueryData(queryKey);
    if (current !== undefined) {
      owner.pick(
        choiceOf(current, { start: thread.start, anonymized }),
        change,
      );
      return;
    }
    if (storedView.type === "error" && change.runTarget !== undefined) {
      thread.startOn(change.runTarget);
      renderStart();
    }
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
      runTarget:
        runOn === "choice"
          ? {
              type: "choice",
              selected: runTarget,
              // Said only while the chat shows its start, not a pick.
              startedInCloud: desired === null ? cloudStart : null,
              select: (target) => {
                detached(
                  rememberLastRunOn(activeOrganizationId, target),
                  "chat-composer.remember-run-on",
                );
                // A draft read before this pick, and shown by no composer
                // now, starts from it when it is opened again.
                removeUnshownDraftStarts(queryClient, activeOrganizationId);
                // Picking the member's computer while none is connected
                // opens stella desktop now, so it is ready by the send.
                openDesktopIfOffline({ type: "pick" }, target);
                pick({ runTarget: target });
              },
            }
          : CHAT_RUN_ON_CLOUD_ONLY,
    },
    runTarget,
    getRunTarget,
    awaitPendingSelection: owner.settled,
    awaitStart,
    openDesktopForSend,
  };
};
