import {
  useCallback,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { panic, Result } from "better-result";
import { useFormatter, useTranslations } from "use-intl";

import type { DesktopMatter } from "@stll/api-contract/desktop-time-entries";
import { Temporal } from "@stll/time";
import {
  blocksToHtml,
  blocksToText,
  escapeHtmlText,
  paragraphsToHtml,
} from "@stll/transcript/cleanup";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { formatFileSize } from "@stll/ui/file-size";
import { Heading } from "@stll/ui/heading";
import {
  CircleHelpIcon,
  DictateIcon,
  FileAudioIcon,
  InfoIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "@stll/ui/icons";
import {
  Popover,
  PopoverDescription,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DOT_SCOPE_PHASES, SILENT_DBFS } from "../dictation/dot-scope.logic";
import { DotScope } from "../dictation/DotScope";
import { AudioRetentionWarning } from "../shared/AudioRetentionWarning";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { DESKTOP_FOOTER_HEIGHT } from "../shared/DesktopSidebarFooter";
import type { DictationAccess } from "../shared/dictation-access";
import { detectDesktopPlatform } from "../shared/shortcut-keys";
import { WindowDragRegion } from "../shared/WindowDragRegion";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  folderShortfalls,
  isSavedFolder,
  isSaveProgress,
  TRANSCRIBE_SAVE_PROGRESS_EVENT,
  uploadedPercent,
} from "./matter-folder-save";
import type {
  FolderShortfall,
  MatterFolderRequest,
  SavedFolder,
  SaveProgress,
} from "./matter-folder-save";
import { createStartDesk, keptFile } from "./start-desk";
import type {
  ReadyFile,
  StartDesk,
  StartDeskEvent,
  StartDeskState,
  StartNotice,
  StartReadiness,
} from "./start-desk";
import {
  createHistoryWriter,
  forgetWriters,
  isHistoryEntry,
  THIS_COMPUTER_MODEL,
  transcriptOf,
} from "./transcribe-history";
import type {
  HistoryEntry,
  HistoryListItem,
  HistoryTranscript,
  HistoryWriter,
  HistoryWriters,
  HistoryWriterState,
  Kept,
  PutRequest,
} from "./transcribe-history";
import {
  PANE_HEADER_HEIGHT,
  RECORDING_HEADER_HEIGHT,
} from "./transcribe-layout";
import {
  formatTimestamp,
  isFileChoice,
  isFinished,
  isPieceText,
  isShownModel,
  isTranscribeSnapshot,
  paragraphsOf,
  progressShare,
  recordingTitle,
  TRANSCRIBE_FILE_EVENT,
  TRANSCRIBE_FINISHED_EVENT,
  TRANSCRIBE_LIVE_LEVEL_EVENT,
  TRANSCRIBE_LIVE_REQUEST_EVENT,
  TRANSCRIBE_PIECE_EVENT,
  transcriptText,
  wholeMinutes,
} from "./transcribe-logic";
import type {
  Finished,
  Paragraph,
  PieceText,
  RecordingModel,
  RefusedReason,
  ShownModel,
  Started,
  TranscribeDestination,
  TranscribeFailure,
  TranscribeSnapshot,
} from "./transcribe-logic";
import type {
  CleanedEditing,
  CleanupForm,
  RecordingCleanup,
} from "./TranscribeCleanup";
import {
  cleanedParts,
  CleanedText,
  CleanupOffer,
  CleanupStyleMenu,
  PaneActions,
  storedCleanup,
  useCleanedEditing,
  useCopyFormat,
  useRecordingCleanup,
} from "./TranscribeCleanup";
import { TranscribeMatterPicker } from "./TranscribeMatterPicker";
import { TranscribeSidebar } from "./TranscribeSidebar";
import type { Selected, SessionRow } from "./TranscribeSidebar";
import {
  DeleteTranscriptDialog,
  TranscribeCloseGuard,
  UnsavedChangesDialog,
  useGuardedSwitch,
  useHistoryList,
} from "./TranscribeWorkspace";
import { useTranscriptSaveOptions } from "./use-transcript-save-options";

const MAC = detectDesktopPlatform(navigator.userAgent) === "mac";

type Session = {
  job: number;
  source: "file" | "live";
  file: ReadyFile;
  model: RecordingModel | null;
  matter: DesktopMatter | null;
  /** Cleanup starts on its own; otherwise the speaker asks for it. */
  autoCleanup: boolean;
  /** When it started, in milliseconds since the epoch. */
  startedAt: number;
  /** Keeps the transcript in the history once it ends. */
  writer: HistoryWriter;
};

const putEntry = async (entry: PutRequest): Promise<unknown> =>
  invoke<unknown>("transcribe_history_put", { entry });

/** How the list shows the window's own transcription. */
const sessionRow = (
  session: Session,
  outcome: Finished | null,
  keptId: string | null,
): SessionRow => ({
  fileName: session.file.name,
  running: outcome === null,
  durationMs: session.file.durationMs,
  startedAt: session.startedAt,
  keptId,
});

/** Keeps a new transcription in the history, once it has text. */
const newTranscriptWriter = (onKept: (kept: Kept) => void) =>
  createHistoryWriter({ kept: null, written: null, put: putEntry, onKept });

/** The id a session's transcript is kept under. */
type SessionKept = { job: number; id: string };

const sessionWriterKey = (job: number) => `session:${job}`;

/** Registers a new transcription's writer, forgetting those of earlier
 *  ones with nothing left to write. One still failing stays, so its change
 *  is offered again before the window moves on. */
const addSessionWriter = (
  writers: HistoryWriters,
  job: number,
  writer: HistoryWriter,
) => {
  forgetWriters(
    writers,
    (key, { status }) => key.startsWith("session:") && status === "saved",
  );
  writers.set(sessionWriterKey(job), writer);
};
const pastWriterKey = (id: string) => `past:${id}`;

type Saving =
  | { status: "idle" }
  | { status: "saving"; progress: SaveProgress | null }
  | { status: "saved"; folder: SavedFolder }
  | { status: "failed" };

/** What the user has open: a past transcript, or the current transcription.
 *  Whether that is the session or the start view follows from the session, so
 *  the start view never stands in front of one still open. */
type Opened = Extract<Selected, { kind: "past" }> | { kind: "current" };

const shownOf = (opened: Opened, session: Session | null): Selected => {
  if (opened.kind === "past") {
    return opened;
  }
  return session === null ? { kind: "new" } : { kind: "session" };
};

/** The Transcribe window: transcripts kept on this computer beside a new
 *  transcription. Choose a file, read its text as it is transcribed, copy,
 *  save or revise it, and open any past one again. */
const TranscribeApp = () => {
  const t = useTranslations("transcribe");
  const [opened, setOpened] = useState<Opened>({ kind: "current" });
  // Every transcript's writer, kept while its view is closed: a change on
  // its way still lands, and none is dropped on switching.
  const [writers] = useState<HistoryWriters>(() => new Map());
  const { list, reloadList } = useHistoryList();
  // The id the running or last session's transcript is kept under.
  const [sessionKept, setSessionKept] = useState<SessionKept | null>(null);
  const [deleting, setDeleting] = useState<HistoryListItem | null>(null);
  const [destination, setDestination] =
    useState<TranscribeDestination>("local");
  const [matter, setMatter] = useState<DesktopMatter | null>(null);
  const [desk] = useState(createStartDesk);
  const { live: liveStart, notice } = useSyncExternalStore(
    desk.subscribe,
    desk.getSnapshot,
  );
  const startKept = useRef<(() => void) | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  // What the next chosen file starts with, read by the event handler
  // without resubscribing; written where the choices change.
  const options = useRef<StartOptions>({
    destination: "local",
    matter: null,
    snapshot: null,
    model: MODEL_LOADING,
  });
  const chooseDestination = (next: TranscribeDestination) => {
    options.current.destination = next;
    setDestination(next);
  };
  const chooseMatter = (next: DesktopMatter | null) => {
    options.current.matter = next;
    setMatter(next);
  };

  const { snapshot, loadFailed, setLoadFailed, loadSnapshot } =
    useTranscribeSnapshot({
      onLoaded: (loaded) => {
        options.current.destination = loaded.destination;
        options.current.snapshot = loaded;
        setDestination(loaded.destination);
      },
    });
  const { model, reloadModel } = useShownModel({
    onModel: (next) => {
      options.current.model = next;
    },
    cloudAvailable: snapshot?.cloudAccess === "available",
  });
  const { pieces, finished, clearProgress } = useTranscribeProgress();

  const outcome =
    session === null
      ? null
      : (finished.find((entry) => entry.job === session.job) ?? null);
  const { guardRecording, recordingView, deleteQuestion, unsaved } =
    useUnsavedRecording(session, outcome);

  /** Ends the session the window shows, once its transcript is kept. */
  const endSession = () => {
    if (session !== null) {
      writers.delete(sessionWriterKey(session.job));
    }
    setSession(null);
    clearProgress();
    setSessionKept(null);
    desk.send({ type: "sessionEnded" });
    void invoke("transcribe_clear_file").catch(() => undefined);
  };
  const show = (next: Selected) => {
    if (next.kind === "past") {
      setOpened(next);
      return;
    }
    // A new transcription starts once the last one has ended.
    if (next.kind === "new" && session !== null) {
      guardRecording(
        () => {
          endSession();
          setOpened({ kind: "current" });
        },
        () => undefined,
      );
      return;
    }
    setOpened({ kind: "current" });
  };
  const shown = shownOf(opened, session);
  const { go, ...held } = useGuardedSwitch({ writers, shown, show });

  useExternalSyncEffect(() => {
    const start = async (file: ReadyFile) => {
      const chosen = { ...options.current };
      const result = await Result.tryPromise(async () =>
        invoke<Started>("transcribe_start", {
          request: {
            destination: chosen.destination,
            matterId: chosen.matter?.id ?? null,
            selection: file.selection,
            modelTicket:
              chosen.destination === "cloud" && chosen.model.status === "ready"
                ? chosen.model.model.ticket
                : null,
          },
        }),
      );
      if (Result.isError(result)) {
        // The model or its account may have changed since the window read
        // it: read it again, so its warning shows before a file is started.
        if (chosen.destination === "cloud") {
          reloadModel();
        }
        send({
          type: "startFailed",
          destination: chosen.destination,
          readiness: readinessOf(options.current),
        });
        return;
      }
      send({ type: "startSucceeded" });
      const { job } = result.value;
      const writer = newTranscriptWriter(({ id }) => {
        setSessionKept({ job, id });
        reloadList();
      });
      addSessionWriter(writers, job, writer);
      setSession({
        job,
        source: "file",
        file,
        model: result.value.model,
        matter: chosen.matter,
        autoCleanup: result.value.autoCleanup === true,
        startedAt: Temporal.Now.instant().epochMilliseconds,
        writer,
      });
      // The transcription in progress is what the window shows, once the
      // changes to the transcript shown are kept or let go.
      void go({ kind: "session" });
    };
    const send = (event: StartDeskEvent) => {
      const file = desk.send(event);
      if (file !== null) {
        void start(file);
      }
    };
    startKept.current = () => {
      send({ type: "keptFileAsked", readiness: readinessOf(options.current) });
    };
    const stopFile = subscribeDesktopEvent<unknown>({
      event: TRANSCRIBE_FILE_EVENT,
      handler: ({ payload }) => {
        if (isFileChoice(payload)) {
          send({
            type: "fileAnnounced",
            choice: payload,
            readiness: readinessOf(options.current),
          });
        }
      },
      onError: onSubscriptionError,
    });
    return () => {
      startKept.current = null;
      stopFile();
    };
  }, [desk, go, reloadList, reloadModel, writers]);

  const hasRunningSession =
    session !== null && !finished.some((entry) => entry.job === session.job);
  const { startLive } = useLiveRecordingStart({
    desk,
    options,
    writers,
    guardRecording,
    autoStartLive: snapshot?.autoStartLive === true,
    canAutoStart:
      usableFor({ snapshot, destination, model }) && !hasRunningSession,
    reloadModel,
    reloadList,
    onStarted: (nextSession) => {
      desk.send({ type: "liveStarted" });
      setSession(nextSession);
      void go({ kind: "session" });
    },
    onKept: setSessionKept,
  });

  const keptId =
    session !== null && sessionKept?.job === session.job
      ? sessionKept.id
      : null;

  const onDeleted = (item: HistoryListItem) => {
    // Whatever was left to write to it goes with it.
    forgetWriters(writers, (_key, state) => state.kept?.id === item.id);
    if (item.id === keptId) {
      endSession();
      setOpened({ kind: "current" });
    } else if (opened.kind === "past" && opened.id === item.id) {
      setOpened({ kind: "current" });
    }
    setDeleting(null);
    reloadList();
  };

  const startContent = (
    <TranscribeStartContent
      destination={destination}
      liveStart={liveStart}
      loadFailed={loadFailed}
      matter={matter}
      model={model}
      notice={notice}
      onDestinationChange={chooseDestination}
      onMatterChange={chooseMatter}
      onRetryLoad={() => {
        setLoadFailed(false);
        loadSnapshot();
      }}
      onRetryModel={reloadModel}
      onStartKept={() => {
        startKept.current?.();
      }}
      onStartLive={() => {
        void startLive();
      }}
      snapshot={snapshot}
    />
  );
  const showsSession = shown.kind === "session";
  return (
    <Shell
      sidebar={
        <TranscribeSidebar
          list={list}
          newDisabledReason={
            session !== null && outcome === null
              ? t("progress.transcribing")
              : undefined
          }
          onDelete={setDeleting}
          onNew={() => {
            void go({ kind: "new" });
          }}
          onOpen={(id) => {
            void go({ kind: "past", id });
          }}
          onOpenSession={() => {
            void go({ kind: "session" });
          }}
          onRetry={reloadList}
          selected={shown}
          session={
            session === null ? null : sessionRow(session, outcome, keptId)
          }
        />
      }
    >
      {shown.kind === "past" ? (
        <PastTranscript id={shown.id} key={shown.id} writers={writers} />
      ) : null}
      {shown.kind === "new" ? (
        <div className="row-span-3 flex min-h-0 flex-col">{startContent}</div>
      ) : null}
      {session === null ? null : (
        // Kept while another transcript is shown, so its transcription and
        // cleanup run on.
        <div className={showsSession ? "contents" : "hidden"}>
          {recordingView ?? (
            <LiveScreen
              key={session.job}
              onAnother={() => {
                void go({ kind: "new" });
              }}
              outcome={outcome}
              pieces={pieces.filter((piece) => piece.job === session.job)}
              session={session}
            />
          )}
        </div>
      )}
      <DeleteTranscriptDialog
        item={deleting}
        onClose={() => {
          setDeleting(null);
        }}
        onDeleted={onDeleted}
      />
      <UnsavedChangesDialog
        onDiscard={held.discard}
        onRetry={() => {
          void held.retry();
        }}
        onStay={held.stay}
        open={held.held}
        retryable={held.retryable}
      />
      <TranscribeCloseGuard
        guardRecording={guardRecording}
        unsavedRecording={unsaved}
        report={report}
        writers={writers}
      />
      {deleteQuestion}
    </Shell>
  );
};

export default TranscribeApp;

const useTranscribeSnapshot = ({
  onLoaded,
}: {
  onLoaded: (snapshot: TranscribeSnapshot) => void;
}) => {
  const [snapshot, setSnapshot] = useState<TranscribeSnapshot | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const handleLoaded = useLatestCallback(onLoaded);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const loadSnapshot = useCallback(() => {
    let disposed = false;
    const load = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("transcribe_get_snapshot"),
      );
      if (disposed) {
        return;
      }
      if (Result.isOk(result) && isTranscribeSnapshot(result.value)) {
        if (result.value.running === null) {
          void invoke("transcribe_clear_file").catch(() => undefined);
        }
        setSnapshot(result.value);
        handleLoaded(result.value);
        return;
      }
      report(DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed);
      setLoadFailed(true);
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [handleLoaded]);
  useExternalSyncEffect(() => loadSnapshot(), [loadSnapshot]);
  return { snapshot, loadFailed, setLoadFailed, loadSnapshot };
};

type LiveRecordingStartArgs = {
  desk: StartDesk;
  options: { current: StartOptions };
  writers: HistoryWriters;
  guardRecording: (proceed: () => void, cancel: () => void) => void;
  autoStartLive: boolean;
  canAutoStart: boolean;
  reloadModel: () => void;
  reloadList: () => void;
  onStarted: (session: Session) => void;
  onKept: (kept: SessionKept) => void;
};

const useLiveRecordingStart = ({
  desk,
  options,
  writers,
  guardRecording,
  autoStartLive,
  canAutoStart,
  reloadModel,
  reloadList,
  onStarted,
  onKept,
}: LiveRecordingStartArgs) => {
  const t = useTranslations("transcribe");
  const autoStartHandled = useRef(false);
  const pendingTrayLive = useRef(false);

  const startLive = useLatestCallback(async () => {
    const chosen = options.current;
    if (!usableFor(chosen) || desk.getSnapshot().live === "starting") {
      return;
    }
    desk.send({ type: "liveAsked" });
    const result = await Result.tryPromise(async () =>
      invoke<Started>("transcribe_start_live", {
        request: {
          destination: chosen.destination,
          matterId: chosen.matter?.id ?? null,
          modelTicket:
            chosen.destination === "cloud" && chosen.model.status === "ready"
              ? chosen.model.model.ticket
              : null,
        },
      }),
    );
    if (Result.isError(result)) {
      desk.send(
        result.error.cause === "lidClosed"
          ? { type: "liveFailed", reason: "lidClosed" }
          : { type: "liveFailed" },
      );
      if (chosen.destination === "cloud") {
        reloadModel();
      }
      return;
    }
    const { job } = result.value;
    const writer = newTranscriptWriter(({ id }) => {
      onKept({ job, id });
      reloadList();
    });
    addSessionWriter(writers, job, writer);
    onStarted({
      job,
      source: "live",
      file: {
        status: "ready",
        selection: 0,
        name: t("live.title"),
        format: t("live.format"),
        durationMs: null,
      },
      model: result.value.model,
      matter: chosen.matter,
      autoCleanup: result.value.autoCleanup === true,
      startedAt: Temporal.Now.instant().epochMilliseconds,
      writer,
    });
  });

  const onLiveRequested = useLatestCallback(() => {
    if (canAutoStart) {
      guardRecording(
        () => {
          void startLive();
        },
        () => undefined,
      );
    } else {
      pendingTrayLive.current = true;
    }
  });

  useExternalSyncEffect(
    () =>
      subscribeDesktopEvent<unknown>({
        event: TRANSCRIBE_LIVE_REQUEST_EVENT,
        handler: onLiveRequested,
        onError: () => {
          report(DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed);
        },
      }),
    [onLiveRequested],
  );

  useExternalSyncEffect(() => {
    if (!canAutoStart) {
      return undefined;
    }
    const shouldStartFromSnapshot = autoStartLive && !autoStartHandled.current;
    const shouldStartFromTray = pendingTrayLive.current;
    if (!shouldStartFromSnapshot && !shouldStartFromTray) {
      return undefined;
    }
    const timer = globalThis.setTimeout(() => {
      if (shouldStartFromSnapshot) {
        autoStartHandled.current = true;
      }
      if (shouldStartFromTray) {
        pendingTrayLive.current = false;
      }
      guardRecording(
        () => {
          void startLive();
        },
        () => undefined,
      );
    }, 0);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [autoStartLive, canAutoStart, guardRecording, startLive]);

  return { startLive };
};

const TranscribeStartContent = ({
  snapshot,
  loadFailed,
  onRetryLoad,
  destination,
  onDestinationChange,
  matter,
  onMatterChange,
  model,
  onRetryModel,
  notice,
  onStartKept,
  onStartLive,
  liveStart,
}: {
  snapshot: TranscribeSnapshot | null;
  loadFailed: boolean;
  onRetryLoad: () => void;
  destination: TranscribeDestination;
  onDestinationChange: (destination: TranscribeDestination) => void;
  matter: DesktopMatter | null;
  onMatterChange: (matter: DesktopMatter | null) => void;
  model: ModelState;
  onRetryModel: () => void;
  notice: StartNotice;
  onStartKept: () => void;
  onStartLive: () => void;
  liveStart: StartDeskState["live"];
}) => {
  if (snapshot === null) {
    return loadFailed ? <LoadFailed onRetry={onRetryLoad} /> : null;
  }
  return (
    <ChooseScreen
      destination={destination}
      liveStart={liveStart}
      matter={matter}
      model={model}
      notice={notice}
      onDestinationChange={onDestinationChange}
      onMatterChange={onMatterChange}
      onRetryModel={onRetryModel}
      onStartKept={onStartKept}
      onStartLive={onStartLive}
      snapshot={snapshot}
    />
  );
};

/** The stella AI model, as far as the window has read it. */
type ModelState =
  | { status: "loading" }
  | { status: "ready"; model: ShownModel }
  | { status: "failed" };

const MODEL_LOADING: ModelState = { status: "loading" };

type StartOptions = {
  destination: TranscribeDestination;
  matter: DesktopMatter | null;
  snapshot: TranscribeSnapshot | null;
  model: ModelState;
};

/** Whether a file chosen now can be transcribed where the window says: on
 *  this computer once its model is there, with stella AI once the model a
 *  recording goes to, and any warning about it, is shown. */
const usableFor = ({
  snapshot,
  destination,
  model,
}: Omit<StartOptions, "matter">): boolean =>
  snapshot !== null &&
  (destination === "local"
    ? snapshot.localReady
    : snapshot.cloudAccess === "available" && model.status === "ready");

/** A file for stella AI before its model is shown waits for the user. */
const readinessOf = (options: StartOptions): StartReadiness => {
  if (usableFor(options)) {
    return "usable";
  }
  return options.destination === "cloud" &&
    options.snapshot?.cloudAccess === "available"
    ? "awaitsModel"
    : "unusable";
};

const report = (
  code:
    | typeof DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed
    | typeof DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
  rejection?: unknown,
) => {
  reportDesktopError({
    code,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
  });
};

const onSubscriptionError = (rejection: unknown) => {
  report(DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed, rejection);
};

/**
 * The model a recording would go to, read before a file can be chosen for
 * stella AI: the window shows it, with its warning where its provider keeps
 * the audio, and a start names it back, through `onModel`.
 */
const useShownModel = ({
  onModel,
  cloudAvailable,
}: {
  onModel: (next: ModelState) => void;
  cloudAvailable: boolean;
}) => {
  const [model, setModel] = useState<ModelState>(MODEL_LOADING);
  const announce = useLatestCallback(onModel);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const loadModel = useCallback(() => {
    let disposed = false;
    const load = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("transcribe_get_model"),
      );
      if (disposed) {
        return;
      }
      const next: ModelState =
        Result.isOk(result) && isShownModel(result.value)
          ? { status: "ready", model: result.value }
          : { status: "failed" };
      announce(next);
      setModel(next);
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [announce]);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const reloadModel = useCallback(() => {
    announce(MODEL_LOADING);
    setModel(MODEL_LOADING);
    loadModel();
  }, [announce, loadModel]);
  useExternalSyncEffect(
    () => (cloudAvailable ? loadModel() : undefined),
    [cloudAvailable, loadModel],
  );
  return { model, reloadModel };
};

/** The pieces transcribed so far and the transcriptions that ended, as
 *  native code announces them. */
const useTranscribeProgress = () => {
  const [pieces, setPieces] = useState<PieceText[]>([]);
  const [finished, setFinished] = useState<Finished[]>([]);
  useMountEffect(() => {
    const stopPiece = subscribeDesktopEvent<unknown>({
      event: TRANSCRIBE_PIECE_EVENT,
      handler: ({ payload }) => {
        if (isPieceText(payload)) {
          setPieces((current) => [...current, payload]);
        }
      },
      onError: onSubscriptionError,
    });
    const stopFinished = subscribeDesktopEvent<unknown>({
      event: TRANSCRIBE_FINISHED_EVENT,
      handler: ({ payload }) => {
        if (isFinished(payload)) {
          setFinished((current) => [...current, payload]);
        }
      },
      onError: onSubscriptionError,
    });
    return () => {
      stopPiece();
      stopFinished();
    };
  });
  const clearProgress = () => {
    setPieces([]);
    setFinished([]);
  };
  return { pieces, finished, clearProgress };
};

const WindowBar = () => {
  const t = useTranslations("transcribe");
  return (
    <header
      className={
        MAC
          ? "flex h-11 shrink-0 items-center border-b ps-20 pe-4"
          : "flex h-11 shrink-0 items-center border-b px-4"
      }
    >
      <Heading level={1} variant="label">
        {t("title")}
      </Heading>
    </header>
  );
};

/** The window: its bar, the transcripts beside, and what is open. */
const Shell = ({
  sidebar,
  children,
}: React.PropsWithChildren<{ sidebar: ReactNode }>) => (
  <main className="bg-background text-foreground flex h-dvh flex-col">
    <WindowDragRegion />
    <WindowBar />
    {/* Both footers share the last track. A longer translation or error
        expands both sides without moving either header. */}
    <div className="grid min-h-0 flex-1 grid-cols-[16rem_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto]">
      {sidebar}
      {/* Keep the content footer directly on this grid. WebKit undercounts
          a wrapped second alert when measuring through a nested subgrid. */}
      {children}
    </div>
  </main>
);

/** A pane's message that it could not load, with Try again. */
const PaneFailed = ({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) => {
  const t = useTranslations("transcribe");
  return (
    <div className="row-span-3 flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-7 py-6 text-center">
      <p className="text-destructive max-w-md text-sm text-pretty" role="alert">
        {message}
      </p>
      <Button onClick={onRetry} size="sm" variant="outline">
        {t("retry")}
      </Button>
    </div>
  );
};

/** What the window shows when it could not read what it can offer. */
const LoadFailed = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations("transcribe");
  return <PaneFailed message={t("failure.load")} onRetry={onRetry} />;
};

const RecordingTile = ({ size }: { size: "large" | "small" }) => (
  <div
    aria-hidden="true"
    className={
      size === "large"
        ? "bg-muted text-muted-foreground flex size-11 shrink-0 items-center justify-center rounded-xl"
        : "bg-muted text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-lg"
    }
  >
    <FileAudioIcon className={size === "large" ? "size-5" : "size-4"} />
  </div>
);

const REFUSED_MESSAGES = {
  dictaphone: "note",
  unsupported: "refused.unsupported",
  tooLong: "refused.tooLong",
  unreadable: "refused.unreadable",
} as const satisfies Record<RefusedReason, string>;

const ChooseScreen = ({
  snapshot,
  destination,
  onDestinationChange,
  matter,
  onMatterChange,
  model,
  onRetryModel,
  notice,
  onStartKept,
  onStartLive,
  liveStart,
}: {
  snapshot: TranscribeSnapshot;
  destination: TranscribeDestination;
  onDestinationChange: (destination: TranscribeDestination) => void;
  matter: DesktopMatter | null;
  onMatterChange: (matter: DesktopMatter | null) => void;
  model: ModelState;
  onRetryModel: () => void;
  notice: StartNotice;
  onStartKept: () => void;
  onStartLive: () => void;
  liveStart: StartDeskState["live"];
}) => {
  const t = useTranslations("transcribe");
  const tDictationNotice = useTranslations("dictation.notice");
  const [dragging, setDragging] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [chooseFailed, setChooseFailed] = useState(false);
  useMountEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        setDragging(payload.type === "enter" || payload.type === "over");
      })
      .then((stop) => {
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
        return undefined;
      })
      .catch(() =>
        report(DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed),
      );
    return () => {
      disposed = true;
      unlisten?.();
    };
  });
  const usable = usableFor({ snapshot, destination, model });
  const kept = keptFile(notice);
  const startingLive = liveStart === "starting";
  const destinationDisabledReason = (() => {
    if (usable) {
      return undefined;
    }
    if (destination === "local") {
      return snapshot.cloudAccess === "available"
        ? t("destination.localMissingCloud")
        : t("destination.localMissing");
    }
    if (snapshot.cloudAccess !== "available") {
      return t("destination.useLocal");
    }
    return model.status === "failed"
      ? t("destination.modelFailed")
      : t("destination.loadingModel");
  })();
  const choose = async () => {
    setChoosing(true);
    setChooseFailed(false);
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("transcribe_choose_file"),
    );
    setChoosing(false);
    if (Result.isError(result)) {
      setChooseFailed(true);
    }
  };
  const chooseDisabledReason = (() => {
    if (choosing) {
      return t("waitingForFileSelection");
    }
    if (startingLive) {
      return t("live.starting");
    }
    return destinationDisabledReason;
  })();
  const canChoose = usable && !choosing;
  let dropZoneClassName =
    "border-border bg-muted/20 relative flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden rounded-xl border-2 border-dashed p-6 text-center";
  if (dragging) {
    dropZoneClassName =
      "border-foreground-disabled bg-muted/60 relative flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden rounded-xl border-2 border-dashed p-6 text-center";
  } else if (canChoose) {
    dropZoneClassName =
      "border-border bg-muted/20 hover:border-foreground/25 hover:bg-muted/35 relative flex min-h-0 flex-1 cursor-pointer flex-col items-center justify-center gap-3 overflow-hidden rounded-xl border-2 border-dashed p-6 text-center";
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-7 py-6">
      <section aria-label={t("drop.title")} className={dropZoneClassName}>
        {canChoose ? (
          <Button
            aria-hidden="true"
            className="absolute inset-0"
            onClick={() => {
              void choose();
            }}
            tabIndex={-1}
            variant="plain"
          />
        ) : null}
        <RecordingTile size="large" />
        <p className="text-3xl font-light tracking-tight text-balance">
          {dragging ? t("drop.release") : t("drop.title")}
        </p>
        <p className="text-muted-foreground max-w-md text-sm text-pretty">
          {t("drop.description")}
        </p>
        <div className="relative z-10 mt-2 flex items-center gap-2">
          <Button
            disabled={!usable || choosing || startingLive}
            disabledReason={chooseDisabledReason}
            onClick={() => {
              void choose();
            }}
          >
            {t("drop.choose")}
          </Button>
          <Button
            disabled={!usable || choosing || startingLive}
            disabledReason={
              startingLive ? t("live.starting") : destinationDisabledReason
            }
            onClick={onStartLive}
            variant="outline"
          >
            <DictateIcon aria-hidden="true" />
            {t("drop.record")}
          </Button>
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  aria-label={t("drop.formatsLabel")}
                  size="icon"
                  tooltip={t("drop.formatsLabel")}
                  variant="muted"
                />
              }
            >
              <CircleHelpIcon aria-hidden="true" />
            </PopoverTrigger>
            <PopoverPopup align="center" className="w-72">
              <PopoverTitle>{t("drop.formatsLabel")}</PopoverTitle>
              <PopoverDescription>
                {MAC ? t("drop.formatsMac") : t("drop.formats")}
              </PopoverDescription>
            </PopoverPopup>
          </Popover>
        </div>
        {liveStart === "failed" || liveStart === "lidClosed" ? (
          <div className="flex max-w-md flex-col items-center gap-2">
            <p className="text-destructive text-xs text-pretty" role="alert">
              {liveStart === "lidClosed"
                ? tDictationNotice("lidClosedBody")
                : t("live.failed")}
            </p>
            {liveStart === "lidClosed" ? (
              <Button
                className="relative z-10"
                onClick={() => {
                  invoke("transcribe_open_settings", {
                    target: "microphone",
                  }).catch((error: unknown) => {
                    report(DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed, error);
                  });
                }}
                size="sm"
                variant="outline"
              >
                {tDictationNotice("chooseMicrophone")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {notice.type === "refused" ? (
          <p
            className="text-destructive max-w-md text-xs text-pretty"
            role="alert"
          >
            {t(REFUSED_MESSAGES[notice.file.reason], {
              name: notice.file.name,
            })}
          </p>
        ) : null}
        {kept === null ? null : (
          <div className="flex max-w-md flex-col items-center gap-2">
            <p className="text-foreground-strong-muted text-xs text-pretty">
              {t("kept.ready", { name: kept.name })}
            </p>
            <Button
              className="relative z-10"
              disabled={!usable}
              disabledReason={destinationDisabledReason}
              onClick={onStartKept}
              size="sm"
              variant="outline"
            >
              {t("kept.start")}
            </Button>
          </div>
        )}
        {notice.type === "failed" || chooseFailed ? (
          <p className="text-destructive max-w-md text-xs" role="alert">
            {t("failure.start")}
          </p>
        ) : null}
      </section>
      <div className="bg-card divide-y overflow-hidden rounded-xl border">
        <div className="flex min-h-12 items-center gap-3 px-4 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t("destination.title")}</p>
            <DestinationNote
              cloudAccess={snapshot.cloudAccess}
              destination={destination}
              localReady={snapshot.localReady}
              model={model}
              onRetryModel={onRetryModel}
            />
          </div>
          <ToggleGroup<TranscribeDestination>
            aria-label={t("destination.title")}
            onValueChange={(value) => {
              const next = value.at(0);
              if (next !== undefined) {
                onDestinationChange(next);
              }
            }}
            size="sm"
            value={[destination]}
          >
            <ToggleGroupItem<TranscribeDestination> value="local">
              {t("destination.thisComputer")}
            </ToggleGroupItem>
            {snapshot.cloudAccess === "available" ? (
              <ToggleGroupItem<TranscribeDestination> value="cloud">
                {t("destination.cloud")}
              </ToggleGroupItem>
            ) : null}
          </ToggleGroup>
        </div>
        <div className="flex min-h-12 items-center gap-3 px-4 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t("matter.title")}</p>
            <p className="text-muted-foreground text-xs text-pretty">
              {t("matter.description")}
            </p>
          </div>
          <TranscribeMatterPicker matter={matter} onChange={onMatterChange} />
        </div>
      </div>
    </div>
  );
};

/** What the chosen destination needs, in one quiet line. */
const DestinationNote = ({
  destination,
  localReady,
  cloudAccess,
  model,
  onRetryModel,
}: {
  destination: TranscribeDestination;
  localReady: boolean;
  cloudAccess: DictationAccess;
  model: ModelState;
  onRetryModel: () => void;
}) => {
  const t = useTranslations("transcribe");
  const dictationT = useTranslations("dictation.destination");
  if (
    destination === "local" &&
    !localReady &&
    (cloudAccess !== "available" ||
      model.status !== "ready" ||
      !model.model.provider?.trim())
  ) {
    return (
      <p className="text-muted-foreground text-xs text-pretty">
        {cloudAccess === "available"
          ? t("destination.localMissingCloud")
          : t("destination.localMissing")}
      </p>
    );
  }
  if (destination === "local" && localReady) {
    return (
      <p className="text-muted-foreground text-xs text-pretty">
        {cloudAccess === "managed"
          ? dictationT("managed")
          : t("destination.localDescription")}
      </p>
    );
  }
  if (model.status === "failed") {
    return (
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-destructive text-xs text-pretty" role="alert">
          {t("destination.modelFailed")}
        </p>
        <Button onClick={onRetryModel} size="xs" variant="ghost">
          {t("retry")}
        </Button>
      </div>
    );
  }
  if (model.status === "loading") {
    return (
      <p className="text-muted-foreground text-xs text-pretty">
        {t("destination.loadingModel")}
      </p>
    );
  }
  const { displayName, provider, retainsData } = model.model;
  return (
    <>
      {retainsData ? (
        <AudioRetentionWarning model={model.model} recording />
      ) : (
        <p className="text-muted-foreground text-xs text-pretty">
          {provider?.trim()
            ? t("destination.cloudDescriptionProvider", {
                model: displayName,
                provider,
              })
            : t("destination.cloudDescriptionModel", { model: displayName })}
        </p>
      )}
      {!localReady ? (
        <p className="text-muted-foreground text-xs text-pretty">
          {t("destination.localMissing")}
        </p>
      ) : null}
    </>
  );
};

const FAILURE_MESSAGES = {
  modelMissing: "failure.modelMissing",
  local: "failure.thisComputer",
  cloud: "failure.cloud",
  unreadable: "failure.unreadable",
  tooLong: "failure.tooLong",
} as const satisfies Record<TranscribeFailure, string>;

type TranscriptActionReasonOptions = {
  hasText: boolean;
  running: boolean;
  saving: Saving;
  cleanup: Pick<RecordingCleanup, "busy" | "parts" | "running" | "started">;
  /** Why the cleaned-up text cannot be copied before cleanup started. */
  notCleanedReason: string;
};

const transcriptActionReasons = (
  {
    hasText,
    running,
    saving,
    cleanup,
    notCleanedReason,
  }: TranscriptActionReasonOptions,
  t: (
    key:
      | "progress.transcribing"
      | "result.noSpeech"
      | "result.savingToMatter"
      | "result.alreadySaved"
      | "cleaned.running",
  ) => string,
) => {
  const noTranscriptReason = t(
    running ? "progress.transcribing" : "result.noSpeech",
  );
  const raw = hasText ? undefined : noTranscriptReason;
  const save = (() => {
    if (running) {
      return t("progress.transcribing");
    }
    if (saving.status === "saving") {
      return t("result.savingToMatter");
    }
    // The folder takes the cleaned-up text too, so a save waits for it.
    if (cleanup.running) {
      return t("cleaned.running");
    }
    if (saving.status === "saved") {
      return t("result.alreadySaved");
    }
    return raw;
  })();
  const cleaned = (() => {
    if (!cleanup.running && cleanup.parts.length > 0) {
      return undefined;
    }
    if (cleanup.busy) {
      return t("cleaned.running");
    }
    if (!hasText) {
      return raw;
    }
    if (!cleanup.started) {
      return notCleanedReason;
    }
    return t(running ? "progress.transcribing" : "cleaned.running");
  })();
  return { raw, save, cleaned };
};

/** The transcript of the recording this window transcribes: its text as
 *  it arrives, cleaned up beside it, kept in the history once it ends. */
const LiveScreen = ({
  session,
  pieces,
  outcome,
  onAnother,
}: {
  session: Session;
  pieces: readonly PieceText[];
  outcome: Finished | null;
  onAnother: () => void;
}) => {
  const t = useTranslations("transcribe");
  const [saving, setSaving] = useState<Saving>({ status: "idle" });
  const paragraphs = paragraphsOf(pieces);
  let doneMs = 0;
  for (const piece of pieces) {
    doneMs = Math.max(doneMs, piece.endMs);
  }
  const running = outcome === null;
  const cleanup = useRecordingCleanup({
    job: session.job,
    paragraphs,
    finished: !running,
    autoStart: session.autoCleanup,
  });
  const editing = useCleanedEditing(cleanup);
  const history = useSyncExternalStore(
    session.writer.subscribe,
    session.writer.getSnapshot,
  );
  // Kept as soon as it ends with text, so moving on while cleanup runs
  // loses nothing, then again on every change: cleanup landing, an edit, a
  // save to the matter.
  const settled = outcome !== null && paragraphs.length > 0;
  const savedFolder =
    saving.status === "saved" ? saving.folder.folderName : null;
  const keep = useLatestCallback(() => {
    if (outcome === null || !settled) {
      return;
    }
    session.writer.write({
      fileName: session.file.name,
      format: session.file.format,
      durationMs:
        session.file.durationMs ??
        (outcome.outcome === "done" ? outcome.durationMs : null),
      model: session.model?.displayName ?? THIS_COMPUTER_MODEL,
      matter:
        session.matter === null
          ? null
          : { id: session.matter.id, name: session.matter.name },
      paragraphs,
      cleaned: cleanedForHistory(cleanup, editing),
      savedToMatter:
        savedFolder === null || session.matter === null
          ? null
          : {
              matterId: session.matter.id,
              matterName: session.matter.name,
              folderName: savedFolder,
            },
      outcome: outcome.outcome,
      failure: outcome.outcome === "failed" ? outcome.failure : null,
    });
  });
  useExternalSyncEffect(() => {
    keep();
  }, [
    settled,
    cleanup.running,
    cleanup.markdown,
    editing.markdown,
    savedFolder,
    keep,
  ]);
  return (
    <TranscriptView
      cleanup={cleanup}
      editing={editing}
      fileName={session.file.name}
      history={history}
      includeAudio={true}
      matter={session.matter}
      meta={[
        session.file.durationMs === null
          ? null
          : t("result.minutes", {
              minutes: wholeMinutes(session.file.durationMs),
            }),
        session.file.format,
        session.model === null
          ? t("result.thisComputer")
          : t("result.cloud", { model: session.model.displayName }),
        session.matter === null
          ? null
          : t("result.matter", { name: session.matter.name }),
      ]}
      notCleanedReason={t("cleaned.offerTitle")}
      offer={<CleanupOffer onStart={cleanup.start} />}
      onAnother={onAnother}
      onRetryHistory={session.writer.retry}
      onSavingChange={setSaving}
      paragraphs={paragraphs}
      running={running}
      saving={saving}
      status={{
        job: session.job,
        live: session.source === "live",
        outcome,
        doneMs,
        totalMs: session.file.durationMs,
      }}
    />
  );
};

/** The cleaned-up text as the history keeps it: the AI text, part by part,
 *  and the speaker's edits apart. None until cleanup has finished, so a
 *  half cleaned text is never kept as if it were whole. */
const cleanedForHistory = (
  cleanup: RecordingCleanup,
  editing: CleanedEditing,
): HistoryTranscript["cleaned"] =>
  cleanup.started && !cleanup.running && cleanup.parts.length > 0
    ? {
        markdown: cleanup.markdown,
        instructions: cleanup.instructions,
        edited: editing.edited ? editing.markdown : null,
        parts: cleanedParts(cleanup),
      }
    : null;

type PastLoad =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; entry: HistoryEntry; writer: HistoryWriter };

/** A transcript kept on this computer, read back to revise. */
const PastTranscript = ({
  id,
  writers,
}: {
  id: string;
  writers: HistoryWriters;
}) => {
  const t = useTranslations("transcribe");
  const [load, setLoad] = useState<PastLoad>({ status: "loading" });
  const [reads, setReads] = useState(0);
  useExternalSyncEffect(() => {
    let disposed = false;
    const read = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("transcribe_history_get", { id }),
      );
      if (disposed) {
        return;
      }
      if (Result.isError(result) || !isHistoryEntry(result.value)) {
        setLoad({ status: "failed" });
        return;
      }
      const entry = result.value;
      // Every earlier change to it was kept before it opened, so the
      // revision read is the newest.
      const writer = createHistoryWriter({
        kept: {
          id: entry.id,
          revision: entry.revision,
          expiresAt: entry.expiresAt,
        },
        written: transcriptOf(entry),
        put: putEntry,
      });
      writers.set(pastWriterKey(entry.id), writer);
      setLoad({ status: "ready", entry, writer });
    };
    void read();
    return () => {
      disposed = true;
    };
  }, [id, reads, writers]);
  if (load.status === "failed") {
    return (
      <PaneFailed
        message={t("history.openFailed")}
        onRetry={() => {
          setLoad({ status: "loading" });
          setReads((count) => count + 1);
        }}
      />
    );
  }
  if (load.status === "loading") {
    return <TranscriptLoading />;
  }
  return <PastScreen entry={load.entry} writer={load.writer} />;
};

/** The shape of an opened transcript while it is read. */
const TranscriptLoading = () => (
  <div aria-hidden="true" className="row-span-3 flex min-h-0 flex-1 flex-col">
    <div
      data-recording-header=""
      className={cn(
        RECORDING_HEADER_HEIGHT,
        "flex shrink-0 items-center gap-3 border-b px-7",
      )}
    >
      <RecordingTile size="small" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton className="h-3 w-56 rounded-full" />
        <Skeleton className="h-2.5 w-40 rounded-full" />
      </div>
    </div>
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      {(["raw", "cleaned"] as const).map((pane) => (
        <div
          className="flex flex-col gap-3 border-e px-7 pt-16 last:border-e-0"
          key={pane}
        >
          <Skeleton className="h-2.5 w-11/12 rounded-full" />
          <Skeleton className="h-2.5 w-4/5 rounded-full" />
          <Skeleton className="h-2.5 w-2/3 rounded-full" />
        </div>
      ))}
    </div>
  </div>
);

/** How a kept transcript ended, as the status row says it. */
const finishedOf = (entry: HistoryEntry): Finished => {
  switch (entry.outcome) {
    case "done":
      return { outcome: "done", job: 0, durationMs: entry.durationMs ?? 0 };
    case "stopped":
      return { outcome: "stopped", job: 0 };
    case "failed":
      return entry.failure === null
        ? panic("A failed transcript names its failure")
        : { outcome: "failed", job: 0, failure: entry.failure };
    default:
      entry.outcome satisfies never;
      return panic("Unhandled transcript outcome");
  }
};

const PastScreen = ({
  entry,
  writer,
}: {
  entry: HistoryEntry;
  writer: HistoryWriter;
}) => {
  const t = useTranslations("transcribe");
  const format = useFormatter();
  const [saving, setSaving] = useState<Saving>(() =>
    entry.savedToMatter === null
      ? { status: "idle" }
      : {
          status: "saved",
          folder: {
            folderName: entry.savedToMatter.folderName,
            files: [],
            notFiled: [],
            audio: { outcome: "notIncluded" },
          },
        },
  );
  const cleanup = storedCleanup(entry.cleaned);
  const editing = useCleanedEditing(cleanup, entry.cleaned?.edited ?? null);
  const history = useSyncExternalStore(writer.subscribe, writer.getSnapshot);
  const savedFolder =
    saving.status === "saved" ? saving.folder.folderName : null;
  const matter = entry.matter ?? null;
  const keep = useLatestCallback((folder: string | null = savedFolder) => {
    writer.write({
      ...transcriptOf(entry),
      cleaned: cleanedForHistory(cleanup, editing),
      savedToMatter:
        folder === null || matter === null
          ? null
          : {
              matterId: matter.id,
              matterName: matter.name,
              folderName: folder,
            },
    });
  });
  // A save that lands after the speaker moved on is still kept: the folder
  // it made is written from here, not from a screen no longer shown.
  const onSavingChange: Dispatch<SetStateAction<Saving>> = (next) => {
    setSaving(next);
    if (typeof next !== "function" && next.status === "saved") {
      keep(next.folder.folderName);
    }
  };
  // The writer skips what it already holds, so opening writes nothing.
  useExternalSyncEffect(() => {
    keep();
  }, [editing.markdown, editing.edited, savedFolder, keep]);
  // A stopped transcript says how far it got: as far as its last paragraph.
  const doneMs = entry.paragraphs.at(-1)?.startMs ?? 0;
  return (
    <TranscriptView
      cleanup={cleanup}
      editing={editing}
      fileName={entry.fileName}
      history={history}
      includeAudio={false}
      matter={matter}
      meta={[
        format.dateTime(entry.createdAt, {
          dateStyle: "medium",
          timeStyle: "short",
        }),
        entry.durationMs === null
          ? null
          : t("result.minutes", { minutes: wholeMinutes(entry.durationMs) }),
        entry.format,
        entry.model === THIS_COMPUTER_MODEL
          ? t("result.thisComputer")
          : t("result.cloud", { model: entry.model }),
        matter === null ? null : t("result.matter", { name: matter.name }),
      ]}
      notCleanedReason={t("history.notCleaned")}
      offer={
        <p className="text-muted-foreground max-w-md pt-2 text-sm text-pretty">
          {t("history.notCleaned")}
        </p>
      }
      onRetryHistory={writer.retry}
      onSavingChange={onSavingChange}
      paragraphs={entry.paragraphs}
      running={false}
      saving={saving}
      status={{
        job: 0,
        outcome: finishedOf(entry),
        doneMs,
        totalMs: entry.durationMs,
      }}
    />
  );
};

/** Saves a transcript to its matter and reports how far it is. */
const saveToMatterFolder = async (
  request: MatterFolderRequest,
  setSaving: Dispatch<SetStateAction<Saving>>,
) => {
  setSaving({ status: "saving", progress: null });
  // Progress belongs to this save only: heard from before the save starts,
  // so no stage is missed, and dropped once it answers. Without it the row
  // says Saving… until then.
  const stopProgress = await new Promise<() => void>((resolve) => {
    const stop = subscribeDesktopEvent<unknown>({
      event: TRANSCRIBE_SAVE_PROGRESS_EVENT,
      handler: ({ payload }) => {
        if (isSaveProgress(payload)) {
          setSaving((current) =>
            current.status === "saving"
              ? { status: "saving", progress: payload }
              : current,
          );
        }
      },
      onError: () => {
        resolve(stop);
      },
      onSubscribed: () => {
        resolve(stop);
      },
    });
  });
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("transcribe_save_to_matter_folder", { request }),
  );
  stopProgress();
  setSaving(
    Result.isOk(result) && isSavedFolder(result.value)
      ? { status: "saved", folder: result.value }
      : { status: "failed" },
  );
};

type RestyleConfirmProps = {
  onClose: () => void;
  onConfirm: () => void;
};

const RestyleConfirm = ({ onClose, onConfirm }: RestyleConfirmProps) => {
  const t = useTranslations("transcribe");
  const tClipboardSettings = useTranslations("clipboardSettings");
  return (
    <DestructiveConfirm
      cancelLabel={t("history.cancel")}
      confirmLabel={t("cleaned.discardEdits")}
      description={t("cleaned.restyleConfirmation")}
      describeFailure={() => tClipboardSettings("errorSave")}
      onConfirm={async () => {
        onConfirm();
        return await Promise.resolve("done" as const);
      }}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      title={t("cleaned.discardEdits")}
    />
  );
};

const RecordingName = ({
  fileName,
  meta,
}: {
  fileName: string;
  meta: string;
}) => (
  <>
    <RecordingTile size="small" />
    <div className="min-w-0 flex-1">
      <TruncatedText className="text-sm font-semibold" render={<bdi />}>
        {fileName}
      </TruncatedText>
      <TruncatedText
        className="text-muted-foreground mt-0.5 text-xs"
        render={<p />}
      >
        {meta}
      </TruncatedText>
    </div>
  </>
);
const PANE_HEADER = cn(
  PANE_HEADER_HEIGHT,
  "flex shrink-0 items-center gap-1 border-b ps-7 pe-2 lg:gap-2 lg:pe-4",
);
/** One transcript: the text beside its cleaned-up version, each with
 *  Copy and Save as, Save to matter, and the status row. */
const TranscriptView = ({
  fileName,
  meta: metaParts,
  matter,
  paragraphs,
  running,
  includeAudio,
  cleanup,
  editing,
  offer,
  notCleanedReason,
  saving,
  onSavingChange: setSaving,
  history,
  onRetryHistory,
  status,
  onAnother,
}: {
  fileName: string;
  meta: readonly (string | null)[];
  matter: { id: string; name: string } | null;
  paragraphs: readonly Paragraph[];
  running: boolean;
  /** The recording goes to the matter too: only while the window holds it. */
  includeAudio: boolean;
  cleanup: RecordingCleanup;
  editing: CleanedEditing;
  /** What the cleaned-up pane shows before cleanup has run. */
  offer: ReactNode;
  notCleanedReason: string;
  saving: Saving;
  onSavingChange: Dispatch<SetStateAction<Saving>>;
  history: HistoryWriterState;
  onRetryHistory: () => void;
  status: {
    job: number;
    live?: boolean;
    outcome: Finished | null;
    doneMs: number;
    totalMs: number | null;
  };
  /** Shown while the transcript is this window's own recording. */
  onAnother?: (() => void) | undefined;
}) => {
  const t = useTranslations("transcribe");
  const [actionFailed, setActionFailed] = useState(false);
  const rawTitleId = useId();
  const cleanedTitleId = useId();
  const hasText = paragraphs.length > 0;
  const title = recordingTitle(fileName);
  const meta = metaParts.filter((part) => part !== null);
  const [copyFormat, setCopyFormat] = useCopyFormat();
  // The style asked for while the text holds edits it would replace.
  const [restyle, setRestyle] = useState<CleanupForm | null>(null);
  const cleanedBlocks = editing.blocks;
  const reasons = transcriptActionReasons(
    { hasText, running, saving, cleanup, notCleanedReason },
    t,
  );
  const copy = async (text: string, html: string | null) => {
    const result = await Result.tryPromise(async () =>
      html === null
        ? invoke("transcribe_copy_text", { text })
        : invoke("transcribe_copy_rich", { text, html }),
    );
    setActionFailed(Result.isError(result));
    return Result.isOk(result);
  };
  let cleanedStatus = "";
  if (cleanup.running && hasText) {
    cleanedStatus = cleanup.busy ? t("cleaned.running") : t("cleaned.waiting");
  } else if (cleanup.failed > 0 && !editing.edited) {
    cleanedStatus = t("cleaned.failedCount", { count: cleanup.failed });
  }
  const instructionsLabel = t("cleaned.instructionsLabel");
  const cleanedPlain = [
    ...(cleanup.instructions.length > 0
      ? [`${instructionsLabel} ${cleanup.instructions.join(" ")}`]
      : []),
    blocksToText(cleanedBlocks),
  ].join("\n\n");
  const cleanedHtml = [
    ...(cleanup.instructions.length > 0
      ? [
          `<p><em>${escapeHtmlText(`${instructionsLabel} ${cleanup.instructions.join(" ")}`)}</em></p>`,
        ]
      : []),
    blocksToHtml(cleanedBlocks),
  ].join("\n");
  const saveOptions = useTranscriptSaveOptions({
    title,
    paragraphs,
    cleaned: { instructions: cleanup.instructions, markdown: editing.markdown },
    cleanedPlain,
    onResult: setActionFailed,
  });
  const saveToMatter = async () => {
    if (matter === null) {
      return;
    }
    const request: MatterFolderRequest = {
      matterId: matter.id,
      title,
      paragraphs,
      transcriptName: t("result.documentTitle", { title }),
      cleanedName: t("matterFolder.cleanedTitle", { title }),
      instructionsLabel: t("matterFolder.instructionsLabel"),
      // The cleaned-up text as shown: the speaker's edits once there are any.
      cleaned:
        editing.editable && editing.markdown.trim() !== ""
          ? { markdown: editing.markdown, instructions: cleanup.instructions }
          : null,
      includeAudio,
    };
    await saveToMatterFolder(request, setSaving);
  };
  return (
    <>
      <div
        data-recording-header=""
        className={cn(
          RECORDING_HEADER_HEIGHT,
          "flex shrink-0 items-center gap-3 border-b px-7",
        )}
      >
        <RecordingName fileName={fileName} meta={meta.join(" · ")} />
        {matter === null ? null : (
          <Button
            disabled={reasons.save !== undefined}
            disabledReason={reasons.save}
            onClick={() => {
              void saveToMatter();
            }}
            size="sm"
          >
            {saving.status === "saving"
              ? t("result.savingToMatter")
              : t(
                  includeAudio
                    ? "result.saveRecordingToMatter"
                    : "result.saveToMatter",
                )}
          </Button>
        )}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2">
        <section
          aria-labelledby={rawTitleId}
          className="flex min-h-0 flex-col border-e"
        >
          <div data-pane-header="" className={PANE_HEADER}>
            <Heading
              className="min-w-0 flex-1"
              level={2}
              variant="label"
              id={rawTitleId}
            >
              <TruncatedText>{t("result.transcriptTitle")}</TruncatedText>
            </Heading>
            <PaneActions
              copyFormat={copyFormat}
              disabledReason={reasons.raw}
              onCopy={async (format) =>
                await copy(
                  transcriptText(paragraphs, { timestamps: true }),
                  format === "formatted"
                    ? paragraphsToHtml(paragraphs, formatTimestamp)
                    : null,
                )
              }
              onCopyFormatChange={setCopyFormat}
              saveOptions={saveOptions.transcript}
            />
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-3.5 px-7 pt-5 pb-6">
              {paragraphs.map((paragraph) => (
                <div className="flex gap-4" key={paragraph.startMs}>
                  <span className="text-muted-foreground w-12 shrink-0 pt-px text-xs tabular-nums">
                    {formatTimestamp(paragraph.startMs)}
                  </span>
                  <p className="text-foreground-strong-muted max-w-xl text-sm leading-relaxed text-pretty">
                    {paragraph.text}
                  </p>
                </div>
              ))}
              {!running && !hasText ? (
                <p className="text-muted-foreground text-sm">
                  {t("result.noSpeech")}
                </p>
              ) : null}
            </div>
          </ScrollArea>
        </section>
        <section
          aria-labelledby={cleanedTitleId}
          className="flex min-h-0 flex-col"
        >
          <div data-pane-header="" className={cn(PANE_HEADER, "@container")}>
            <div className="flex min-w-0 flex-1 items-baseline gap-2">
              <Heading
                className="min-w-0"
                level={2}
                variant="label"
                id={cleanedTitleId}
              >
                <TruncatedText>{t("cleaned.title")}</TruncatedText>
              </Heading>
            </div>
            {editing.edited ? (
              <Button
                onClick={editing.discard}
                size="xs"
                tooltip={t("cleaned.discardEdits")}
                variant="ghost"
              >
                <Undo2Icon aria-hidden="true" />
                {/* A narrow pane shows the icon alone. */}
                <span className="@max-lg:sr-only">
                  {t("cleaned.discardEdits")}
                </span>
              </Button>
            ) : null}
            {cleanup.setForm !== null && hasText ? (
              <CleanupStyleMenu
                disabledReason={
                  cleanup.running ? t("cleaned.running") : undefined
                }
                form={cleanup.form}
                onChange={(next) => {
                  if (editing.edited) {
                    setRestyle(next);
                    return;
                  }
                  cleanup.setForm?.(next);
                }}
              />
            ) : null}
            <PaneActions
              copyFormat={copyFormat}
              disabledReason={reasons.cleaned}
              onCopy={async (format) =>
                await copy(
                  cleanedPlain,
                  format === "formatted" ? cleanedHtml : null,
                )
              }
              onCopyFormatChange={setCopyFormat}
              saveOptions={saveOptions.cleaned}
            />
          </div>
          <p
            aria-live="polite"
            data-cleanup-status=""
            className="text-muted-foreground text-desc shrink-0 px-7 pt-3 leading-5 empty:pt-0"
          >
            {cleanedStatus}
          </p>
          <ScrollArea className="min-h-0 flex-1">
            <div className="px-7 pt-5 pb-6">
              {hasText && cleanup.started ? (
                <CleanedText cleanup={cleanup} editing={editing} />
              ) : null}
              {hasText && !cleanup.started ? offer : null}
            </div>
          </ScrollArea>
        </section>
      </div>
      {restyle === null ? null : (
        <RestyleConfirm
          onClose={() => setRestyle(null)}
          onConfirm={() => {
            editing.discard();
            cleanup.setForm?.(restyle);
          }}
        />
      )}
      <StatusRow
        actionFailed={actionFailed}
        doneMs={status.doneMs}
        historyProblem={historyProblemOf(history)}
        job={status.job}
        live={status.live === true}
        matterName={matter?.name ?? null}
        onAnother={onAnother}
        onRetryHistory={onRetryHistory}
        outcome={status.outcome}
        saving={saving}
        totalMs={status.totalMs}
      />
    </>
  );
};

/** What the status row says about keeping the latest change. */
const historyProblemOf = ({
  status,
  notKept,
}: HistoryWriterState): "failed" | "gone" | null => {
  if (notKept === "gone") {
    return "gone";
  }
  return status === "failed" ? "failed" : null;
};

/** The row under the text: progress and Stop while it runs, then how it
 *  ended and what was saved. */
const StatusRow = ({
  job,
  live,
  outcome,
  doneMs,
  totalMs,
  saving,
  matterName,
  actionFailed,
  historyProblem,
  onRetryHistory,
  onAnother,
}: {
  job: number;
  live: boolean;
  outcome: Finished | null;
  doneMs: number;
  totalMs: number | null;
  saving: Saving;
  matterName: string | null;
  actionFailed: boolean;
  /** The latest change could not be kept on this computer: `failed` until
   *  Try again keeps it, `gone` when the transcript is no longer kept. */
  historyProblem: "failed" | "gone" | null;
  onRetryHistory: () => void;
  onAnother: (() => void) | undefined;
}) => {
  const t = useTranslations("transcribe");
  const tPreview = useTranslations("dictation.preview");
  const tActivity = useTranslations("activity");
  const [stopping, setStopping] = useState(false);
  const [paused, setPaused] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const loudnessRef = useRef(SILENT_DBFS);
  useExternalSyncEffect(() => {
    if (!live || outcome !== null) {
      loudnessRef.current = SILENT_DBFS;
      return undefined;
    }
    return subscribeDesktopEvent<unknown>({
      event: TRANSCRIBE_LIVE_LEVEL_EVENT,
      handler: ({ payload }) => {
        if (typeof payload === "number" && Number.isFinite(payload)) {
          loudnessRef.current = payload;
        }
      },
      onError: () => {
        report(DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed);
      },
    });
  }, [live, outcome]);
  if (outcome === null) {
    if (live) {
      let liveLabel = tPreview("listening");
      if (stopping) {
        liveLabel = tPreview("finishing");
      } else if (paused) {
        liveLabel = tActivity("paused");
      }
      const togglePause = async () => {
        const nextPaused = !paused;
        setTogglingPause(true);
        const result = await Result.tryPromise(async () =>
          invoke(nextPaused ? "transcribe_pause" : "transcribe_resume", {
            job,
          }),
        );
        if (Result.isOk(result)) {
          setPaused(nextPaused);
          if (nextPaused) {
            loudnessRef.current = SILENT_DBFS;
          }
        }
        setTogglingPause(false);
      };
      return (
        <div
          data-recording-footer=""
          className={cn(
            DESKTOP_FOOTER_HEIGHT,
            "text-muted-foreground flex shrink-0 items-center gap-3 border-t px-7 py-2 text-xs",
          )}
          role="status"
        >
          <span className="text-foreground-strong-muted flex items-center gap-2 font-medium whitespace-nowrap">
            <DictateIcon aria-hidden="true" className="size-3.5" />
            {liveLabel}
          </span>
          <DotScope
            className="h-5 w-28 min-w-0 shrink"
            loudnessRef={loudnessRef}
            phase={
              stopping ? DOT_SCOPE_PHASES.finishing : DOT_SCOPE_PHASES.listening
            }
          />
          <div className="flex-1" />
          <div className="flex items-center gap-2">
            <Button
              disabled={stopping || togglingPause}
              disabledReason={tPreview("finishing")}
              onClick={() => {
                void togglePause();
              }}
              size="xs"
              variant="outline"
            >
              {paused ? tActivity("resume") : tActivity("pause")}
            </Button>
            <Button
              disabled={stopping}
              disabledReason={tPreview("finishing")}
              onClick={() => {
                setStopping(true);
                void invoke("transcribe_stop", { job }).catch(() => {
                  setStopping(false);
                });
              }}
              size="xs"
              variant="default"
            >
              {t("live.finish")}
            </Button>
          </div>
        </div>
      );
    }
    const share = progressShare(doneMs, totalMs);
    return (
      <div
        data-recording-footer=""
        className={cn(
          DESKTOP_FOOTER_HEIGHT,
          "text-muted-foreground flex shrink-0 items-center gap-3 border-t px-7 py-2 text-xs",
        )}
        role="status"
      >
        <span className="text-foreground-strong-muted whitespace-nowrap tabular-nums">
          {totalMs === null
            ? t("progress.runningUnknown", { done: wholeMinutes(doneMs) })
            : t("progress.running", {
                done: Math.min(wholeMinutes(doneMs), wholeMinutes(totalMs)),
                total: wholeMinutes(totalMs),
              })}
        </span>
        <div
          aria-hidden="true"
          className="bg-muted h-1 flex-1 overflow-hidden rounded-full"
        >
          <div
            className="bg-foreground h-full origin-left rounded-full transition-transform duration-200 rtl:origin-right"
            style={{ transform: `scaleX(${share ?? 0})` }}
          />
        </div>
        <Button
          disabled={stopping}
          disabledReason={t("progress.stopping")}
          onClick={() => {
            setStopping(true);
            void invoke("transcribe_stop", { job }).catch(() => {
              setStopping(false);
            });
          }}
          size="xs"
          variant="ghost"
        >
          {t("progress.stop")}
        </Button>
      </div>
    );
  }
  return (
    <div
      data-recording-footer=""
      className={cn(
        DESKTOP_FOOTER_HEIGHT,
        "grid shrink-0 items-center gap-x-3 gap-y-2 border-t px-7 py-2 text-xs wrap-anywhere",
        historyProblem === null
          ? "grid-cols-[minmax(0,1fr)_auto]"
          : "grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]",
      )}
    >
      <div className="min-w-0" role="status">
        <OutcomeLine
          actionFailed={actionFailed}
          doneMs={doneMs}
          matterName={matterName}
          outcome={outcome}
          saving={saving}
        />
      </div>
      {historyProblem === null ? null : (
        <div className="flex min-w-0 items-center gap-2 max-lg:col-span-2 max-lg:row-start-2">
          <p className="text-destructive flex gap-1.5" role="alert">
            <TriangleAlertIcon
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0"
            />
            {historyProblem === "gone"
              ? t("history.gone")
              : t("history.keepFailed")}
          </p>
          {historyProblem === "gone" ? null : (
            <Button onClick={onRetryHistory} size="xs" variant="outline">
              {t("retry")}
            </Button>
          )}
        </div>
      )}
      {onAnother === undefined ? null : (
        <Button
          className="justify-self-start"
          onClick={onAnother}
          size="xs"
          variant="ghost"
        >
          {t("progress.another")}
        </Button>
      )}
    </div>
  );
};

const useUnsavedRecording = (
  session: Session | null,
  outcome: Finished | null,
) => {
  const t = useTranslations("transcribe");
  const recordingOffer =
    session?.source === "live" &&
    (outcome?.outcome === "failed" || outcome?.outcome === "done") &&
    outcome.recording === true
      ? outcome
      : null;
  const [savedJob, setSavedJob] = useState<number | null>(null);
  const unsaved = recordingOffer !== null && recordingOffer.job !== savedJob;
  const [deletion, setDeletion] = useState<{
    proceed: () => void;
    cancel: () => void;
  } | null>(null);
  const guardRecording = useLatestCallback(
    (proceed: () => void, cancel: () => void, onQuestion?: () => void) => {
      if (!unsaved) {
        proceed();
      } else if (deletion === null) {
        onQuestion?.();
        setDeletion({ proceed, cancel });
      } else {
        cancel();
      }
    },
  );

  const recordingView =
    session === null || recordingOffer === null ? null : (
      <SaveRecording
        key={session.job}
        fileName={session.file.name}
        outcome={recordingOffer}
        saved={savedJob === session.job}
        onSaved={() => {
          setSavedJob(session.job);
        }}
      />
    );
  const deleteQuestion = (
    <DestructiveConfirm
      cancelLabel={t("history.cancel")}
      confirmLabel={t("history.delete")}
      describeFailure={() => t("history.deleteFailed")}
      description={t("result.recordingUnsaved")}
      onConfirm={async () => {
        setDeletion(null);
        deletion?.proceed();
        return await Promise.resolve("keep-open" as const);
      }}
      onOpenChange={(open) => {
        if (!open) {
          setDeletion(null);
          deletion?.cancel();
        }
      }}
      open={deletion !== null}
      title={t("result.recordingDelete")}
    />
  );
  return { guardRecording, recordingView, deleteQuestion, unsaved };
};

// Returning from history can mount the same result again. Only the first
// presentation of a live failure should open the native dialog on its own.
const offeredRecordings = new WeakSet<Finished>();

const SaveRecording = ({
  outcome,
  fileName,
  saved,
  onSaved,
}: {
  outcome: Finished;
  fileName: string;
  saved: boolean;
  onSaved: () => void;
}) => {
  const t = useTranslations("transcribe");
  const [state, setState] = useState<"ready" | "saving" | "failed">("ready");
  const saving = useRef(false);
  const save = useLatestCallback(async () => {
    if (saving.current) {
      return;
    }
    offeredRecordings.add(outcome);
    saving.current = true;
    setState("saving");
    const result = await Result.tryPromise(async () =>
      invoke<boolean>("transcribe_save_recording", { job: outcome.job }),
    );
    saving.current = false;
    if (Result.isError(result)) {
      setState("failed");
      return;
    }
    if (result.value) {
      onSaved();
    }
    setState("ready");
  });
  useMountEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (outcome.outcome === "failed" && !offeredRecordings.has(outcome)) {
        void save();
      }
    });
    return () => cancelAnimationFrame(frame);
  });
  return (
    <ScrollArea className="row-span-3 min-h-0">
      <div className="flex flex-col gap-4 px-7 py-5">
        <div className="flex items-center gap-3">
          <RecordingTile size="small" />
          <TruncatedText className="text-sm font-semibold" render={<bdi />}>
            {fileName}
          </TruncatedText>
        </div>
        <div className="flex items-start gap-3 text-sm">
          <div className="min-w-0 flex-1">
            <p className="text-muted-foreground" role="status">
              {saved ? t("result.recordingSaved") : t("failure.recording")}
            </p>
            {state === "failed" ? (
              <p className="text-destructive mt-2" role="alert">
                {t("result.recordingSaveFailed")}
              </p>
            ) : null}
          </div>
          {saved ? null : (
            <Button
              loading={state === "saving"}
              onClick={() => {
                void save();
              }}
              size="sm"
            >
              {t("result.saveRecording")}
            </Button>
          )}
        </div>
      </div>
    </ScrollArea>
  );
};

/** How a save to a matter is getting on, in the status row. */
const saveProgressText = (
  progress: SaveProgress | null,
  t: (
    key:
      | "result.savingToMatter"
      | "matterFolder.preparing"
      | "matterFolder.documents"
      | "matterFolder.uploading"
      | "matterFolder.finishing",
    values?: { percent: number },
  ) => string,
): string => {
  if (progress === null) {
    return t("result.savingToMatter");
  }
  switch (progress.stage) {
    case "preparing":
      return t("matterFolder.preparing");
    case "documents":
      return t("matterFolder.documents");
    case "uploading":
      return t("matterFolder.uploading", {
        percent: uploadedPercent(progress),
      });
    case "finishing":
      return t("matterFolder.finishing");
    default:
      progress satisfies never;
      return panic("Unhandled save progress stage");
  }
};

/** What a saved folder is missing, said plainly. */
const shortfallText = (
  shortfall: FolderShortfall,
  t: (
    key:
      | "matterFolder.cleanedNotFiled"
      | "matterFolder.audioTooLarge"
      | "matterFolder.audioFailed"
      | "matterFolder.audioMissing",
    values?: { size: string },
  ) => string,
  fileSize: (bytes: number) => string,
): string => {
  switch (shortfall.kind) {
    case "cleanedNotFiled":
      return t("matterFolder.cleanedNotFiled");
    case "audioTooLarge":
      return t("matterFolder.audioTooLarge", {
        size: fileSize(shortfall.maxBytes),
      });
    case "audioFailed":
      return t("matterFolder.audioFailed");
    case "audioMissing":
      return t("matterFolder.audioMissing");
    default:
      shortfall satisfies never;
      return panic("Unhandled matter folder shortfall");
  }
};

const OutcomeLine = ({
  outcome,
  doneMs,
  saving,
  matterName,
  actionFailed,
}: {
  outcome: Finished;
  doneMs: number;
  saving: Saving;
  matterName: string | null;
  actionFailed: boolean;
}) => {
  const t = useTranslations("transcribe");
  const format = useFormatter();
  if (saving.status === "saving") {
    return (
      <p className="text-foreground-strong-muted tabular-nums">
        {saveProgressText(saving.progress, t)}
      </p>
    );
  }
  if (saving.status === "saved" && matterName !== null) {
    const shortfalls = folderShortfalls(saving.folder);
    return (
      <div className="flex flex-col gap-0.5">
        <p className="text-foreground-strong-muted text-pretty">
          {t("matterFolder.saved", {
            matter: matterName,
            folder: saving.folder.folderName,
          })}
        </p>
        {shortfalls.map((shortfall) => (
          <p
            className="text-muted-foreground flex gap-1.5 text-pretty"
            key={shortfall.kind}
          >
            <InfoIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
            {shortfallText(shortfall, t, (bytes) =>
              formatFileSize(bytes, format),
            )}
          </p>
        ))}
      </div>
    );
  }
  if (saving.status === "failed" || actionFailed) {
    return (
      <p className="text-destructive flex gap-1.5 text-pretty" role="alert">
        <TriangleAlertIcon
          aria-hidden="true"
          className="mt-px size-3.5 shrink-0"
        />
        {saving.status === "failed"
          ? t("result.saveToMatterFailed")
          : t("result.saveFailed")}
      </p>
    );
  }
  if (outcome.outcome === "failed") {
    return (
      <p className="text-destructive flex gap-1.5 text-pretty" role="alert">
        <TriangleAlertIcon
          aria-hidden="true"
          className="mt-px size-3.5 shrink-0"
        />
        {t(FAILURE_MESSAGES[outcome.failure])}
      </p>
    );
  }
  if (outcome.outcome === "stopped") {
    return (
      <p className="text-muted-foreground">
        {t("progress.stopped", { done: wholeMinutes(doneMs) })}
      </p>
    );
  }
  return (
    <p className="text-muted-foreground">
      {t("progress.done", { total: wholeMinutes(outcome.durationMs) })}
    </p>
  );
};
