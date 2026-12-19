import {
  use,
  useImperativeHandle,
  useState,
  useSyncExternalStore,
} from "react";
import type { Ref } from "react";

import { GlassView } from "expo-glass-effect";
import { Platform, ScrollView, StyleSheet, View } from "react-native";
import { useTranslations } from "use-intl";

import type { ChatLocalRunSteerRefusal } from "@stll/api-contract/chat-run-target";
import { CHAT_CONTEXT_FILE_MAX_MEGABYTES } from "@stll/chat-limits";
import { Button } from "@stll/ui/button";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { registerActiveTurnStop } from "@/components/active-turn-stop";
import { ChatAttachmentChip } from "@/components/chat-attachment-chip";
import { ChatAttachmentPreviewCard } from "@/components/chat-attachment-preview";
import { ComposerAttachMenu } from "@/components/composer-attach-menu";
import {
  dictationClock,
  DictationLevel,
  KeptDictationBar,
} from "@/components/dictate-button";
import { useSharedChatRefusalText } from "@/components/shared-chat-refusal";
import { ThreadMatter } from "@/components/thread-matter";
import { ThreadSteps } from "@/components/thread-steps";
import { useChatAttachments } from "@/components/use-chat-attachments";
import type { AttachmentNotice } from "@/components/use-chat-attachments";
import { HOLD_TO_TALK_MS, useDictation } from "@/components/use-dictation";
import type { DictationNotice } from "@/components/use-dictation";
import { useDictationField } from "@/components/use-dictation-field";
import { useSharedDraft } from "@/components/use-shared-draft";
import { useSession } from "@/connection/session-provider";
import {
  ArrowUpIcon,
  CheckIcon,
  DictateIcon,
  SendIcon,
  SquareIcon,
  XIcon,
} from "@/icons.gen";
import type { LucideIcon } from "@/icons.gen";
import { deviceAccountStore } from "@/native/account-store";
import { getChatDrafts } from "@/native/chat-drafts";
import { canScan, canTakePhoto } from "@/native/document-scanner";
import {
  asWrittenGetsPast,
  attachmentsSendable,
  CHAT_FILES_PER_MESSAGE,
  readyFiles,
} from "@/state/chat-attachments";
import type {
  ChatAttachment,
  ChatDraft,
  DraftSendMode,
  SendRefusal,
} from "@/state/chat-attachments";
import type { DraftSnapshot } from "@/state/chat-drafts";
import { DICTATION_TOTAL_MAX_MS } from "@/state/dictation-chunks";
import { readDictationChoice } from "@/state/dictation-preferences";
import { sizeInUnits } from "@/state/scan-pages";
import { useUiColors } from "@/theme";

/**
 * The message box under a thread: the web's compact composer, laid out by
 * the same `ComposerFrame` (`@stll/ui/composer-frame`), with the (+) control,
 * the text, and the round send button. Sized for a thumb rather than a
 * pointer: body text and 36pt controls, where the web's 28pt controls and
 * 14px text read tiny on a phone. One line sits between its controls; once
 * the text needs a second line it spans the box over the control row, grows
 * to the frame's cap, then scrolls. While an answer is arriving its button
 * stops the answer instead of sending; it can stop once the server has named
 * the turn.
 *
 * The (+) attaches files, as the web's does: a file from Files or a scanned
 * document. Each shows as a chip above the text while it is read, and goes
 * with the message once it is. What went wrong with a file, or with a send,
 * is said above the box.
 *
 * With nothing to send, the round button is a microphone instead: it records
 * until the person taps done (or for a minute at most), and the transcribed
 * text lands in the box to read over before sending.
 */
/** What the thread may do to its composer. */
export type ChatComposerHandle = {
  /** Puts text taken back into the box, such as a queued message to edit,
   *  before what is typed. */
  readonly handBack: (text: string) => void;
};

type ComposerProps = {
  landing?: boolean;
  busy: boolean;
  canStop: boolean;
  /** Dictated text the box starts with, to read over before sending. */
  takeDictated: (() => string | undefined) | undefined;
  /** What the thread may do to the box from outside it. */
  handle?: Ref<ChatComposerHandle> | undefined;
  /**
   * Queues the draft behind the answer arriving now (the web's queue
   * button); undefined where the conversation keeps no queue.
   */
  onQueue?: ((draft: ChatDraft, onRefused: () => void) => boolean) | undefined;
  /** Sends the draft; returns false when it was not taken, so it stays in the box. */
  onSend: (
    draft: ChatDraft,
    onRefused: () => void,
    mode: DraftSendMode,
  ) => boolean;
  /**
   * Hands the draft to the turn answering now, while one that can take it
   * runs (where a plain send steers, `chatSendIntent`); returns false when
   * it was not taken.
   */
  onSteer: ((draft: ChatDraft, onRefused: () => void) => boolean) | undefined;
  onStop: () => void;
  /** What the empty box asks for, where it is not the usual question to stella. */
  placeholder?: string | undefined;
  /** Why the last message was not sent, if it was not. */
  sendError: SendRefusal | undefined;
  /** Why the agent did not take the last steered message, if it did not. */
  steerRefusal: ChatLocalRunSteerRefusal | undefined;
  /** A share from another app the conversation starts with (`src/app/share`). */
  shareId: string | undefined;
};

export const ChatComposer = ({ landing, ...props }: ComposerProps) => {
  const thread = use(ThreadSteps);
  const session = thread?.source.session();
  const matterId = use(ThreadMatter);
  if (!thread || !session) {
    return null;
  }
  const threadId = landing && thread.fresh ? undefined : thread.threadId;
  return (
    <DraftComposer
      key={JSON.stringify([session.signInId, matterId, threadId])}
      destination={{
        session: {
          signInId: session.signInId,
          serverUrl: session.serverUrl,
          userId: session.userId,
        },
        matterId,
        threadId,
      }}
      {...props}
    />
  );
};

type DraftSession = ReturnType<typeof getChatDrafts>;
type DraftEditor = ReturnType<DraftSession["open"]>;

const DraftComposer = ({
  destination,
  takeDictated,
  ...props
}: ComposerProps & { destination: Parameters<DraftSession["open"]>[0] }) => {
  const [editor] = useState(() => getChatDrafts().open(destination));
  const saved = useSyncExternalStore(editor.subscribe, editor.snapshot);
  const loaded = saved !== undefined;
  useExternalSyncEffect(() => {
    if (!loaded) {
      return;
    }
    const dictated = takeDictated?.();
    if (!dictated) {
      return;
    }
    editor.change((text) =>
      text === "" ? dictated : `${text}\n\n${dictated}`,
    );
  }, [editor, loaded, takeDictated]);
  if (!saved) {
    return null;
  }
  return (
    <ReadyComposer
      {...props}
      draft={saved.text}
      setDraft={editor.change}
      storage={saved.storage}
    />
  );
};

const ReadyComposer = ({
  busy,
  canStop,
  handle,
  onQueue,
  onSend,
  onSteer,
  onStop,
  placeholder,
  sendError,
  shareId,
  steerRefusal,
  draft,
  setDraft,
  storage,
}: Omit<ComposerProps, "takeDictated" | "landing"> & {
  draft: string;
  setDraft: DraftEditor["change"];
  storage: DraftSnapshot["storage"];
}) => {
  const t = useTranslations("chat");
  const dictationEnabled = useDictationEnabled();
  useActiveTurnStopRegistration(busy && canStop, onStop);
  const prompt = placeholder ?? t("composerPlaceholder");
  useImperativeHandle(handle, () => ({
    handBack: (text: string) => {
      setDraft((typed) => (typed === "" ? text : `${text}\n\n${typed}`));
    },
  }));
  const files = useChatAttachments();
  useSharedDraft({
    addFiles: files.addFiles,
    onFailed: files.shareFailed,
    onText: (text) => {
      setDraft((typed) => (typed === "" ? text : `${typed}\n\n${text}`));
    },
    shareId,
  });
  const field = useDictationField(draft, setDraft);
  const dictation = useDictation(field.insert, {
    field: "chat",
    matterId: use(ThreadMatter),
  });
  const dictationLine = useDictationLine(dictation);
  const message = draft.trim();
  const notice = useNoticeText({
    notice: files.notice,
    dictationNotice: dictation.notice,
    sendError,
    steerRefusal,
  });
  const hasDraft = message !== "" || files.attachments.length > 0;
  const canSend = hasDraft && attachmentsSendable(files.attachments);

  const send = (mode: DraftSendMode) => {
    if (!canSend) {
      return;
    }
    // A refusal of this send is what the composer shows next, not an older
    // dictation's failure.
    dictation.settleForSend();
    const learned = field.learnOnceSent(message);
    const taken = files.attachments;
    const accepted = onSend(
      { text: message, files: readyFiles(taken) },
      () => {
        // A refusal can arrive after the next draft is already underway.
        setDraft((typed) =>
          typed === "" ? message : `${message}\n\n${typed}`,
        );
        files.restore(taken);
      },
      mode,
    );
    if (accepted) {
      learned();
      setDraft("");
      files.clear();
    }
  };

  const queue = () => {
    if (onQueue === undefined || !canSend) {
      return;
    }
    const learned = field.learnOnceSent(message);
    const taken = files.attachments;
    const accepted = onQueue(
      { text: message, files: readyFiles(taken) },
      () => {
        // Refused after the box was freed, often once the member typed on:
        // what comes back goes before what is in the box, never instead.
        setDraft((typed) =>
          typed === "" ? message : `${message}\n\n${typed}`,
        );
        files.restore(taken);
      },
    );
    if (accepted) {
      learned();
      setDraft("");
      files.clear();
    }
  };

  // Only text goes to an agent while it works.
  const canSteer =
    onSteer !== undefined && message !== "" && files.attachments.length === 0;
  const steer = () => {
    if (onSteer === undefined || !canSteer) {
      return;
    }
    const learned = field.learnOnceSent(message);
    if (
      onSteer({ text: message, files: [] }, () => {
        // A steer is settled later than a send, often after the member typed
        // on: what comes back goes before what is in the box, never instead.
        setDraft((typed) =>
          typed === "" ? message : `${message}\n\n${typed}`,
        );
      })
    ) {
      learned();
      setDraft("");
    }
  };

  // The round button: done while dictating, stop while an answer arrives,
  // send once there is something to send (or when dictation is off), else mic.
  const action = composerAction({
    busy,
    canSend,
    canStop,
    dictation,
    dictationEnabled,
    hasDraft,
    onSend: () => {
      send("as-thread");
    },
    onStop,
    t,
  });

  // On iOS, Liquid Glass: the box is a glass capsule floating over the
  // screen, as the platform's own message fields are. Elsewhere it keeps the
  // web's bordered box.
  const glass = Platform.OS === "ios";

  return (
    <View className={`${glass ? "" : "bg-background"} gap-1 px-4 pt-1 pb-2`}>
      {storage !== "available" ? (
        <Text accessibilityLiveRegion="polite" className="px-1" variant="error">
          {t("draftStorageFailed")}
        </Text>
      ) : null}
      {notice === undefined ? null : (
        <Text accessibilityLiveRegion="polite" className="px-1" variant="error">
          {notice.text}
        </Text>
      )}
      {/* The refused draft is back in the box; this sends it as written. */}
      {notice?.of === "send" && asWrittenGetsPast(sendError) && !busy ? (
        <Button
          className="self-start"
          disabled={!canSend}
          onPress={() => {
            send("as-written");
          }}
          size="sm"
          variant="outline"
        >
          {t("sendWithoutAnonymization")}
        </Button>
      ) : null}
      <KeptDictationBar dictation={dictation} />
      <ComposerFrame
        attachments={
          files.attachments.length === 0 ? null : (
            <ScrollView
              contentContainerStyle={styles.chips}
              horizontal
              keyboardShouldPersistTaps="handled"
              showsHorizontalScrollIndicator={false}
            >
              {files.attachments.map((attachment) => (
                <DraftChip
                  attachment={attachment}
                  key={attachment.id}
                  onRemove={() => {
                    files.remove(attachment.id);
                  }}
                />
              ))}
            </ScrollView>
          )
        }
        Box={glass ? GlassBox : undefined}
        // The raw draft, not the trimmed message: blank lines are still lines
        // the text must not squeeze between the controls.
        empty={draft === ""}
        leading={
          dictation.phase === "idle" ? (
            <ComposerAttachMenu
              onAttachFile={files.pickDocument}
              onScan={canScan() ? files.scanDocument : undefined}
              onTakePhoto={canTakePhoto() ? files.takePhoto : undefined}
            />
          ) : (
            <RoundButton
              enabled={dictation.phase === "recording"}
              filled={false}
              Icon={XIcon}
              label={t("dictationCancel")}
              onPress={dictation.cancel}
            />
          )
        }
        ring="none"
        stature="compact"
        text={
          dictation.phase === "idle" ? (
            <Textarea
              accessibilityLabel={prompt}
              appearance="composer"
              {...field.inputProps}
              placeholder={prompt}
              value={draft}
            />
          ) : (
            <View className="flex-row items-center gap-2">
              <Text
                accessibilityLiveRegion="polite"
                className={
                  dictation.noSignal ? "flex-1" : "text-muted-foreground flex-1"
                }
                variant={dictation.noSignal ? "error" : "body"}
              >
                {dictationLine}
              </Text>
              {dictation.phase === "recording" ? (
                <DictationLevel level={dictation.level} />
              ) : null}
            </View>
          )
        }
        trailing={
          <>
            {/* One send while an answer arrives, as the web's plain send:
                it steers the turn when the turn takes it, else it waits in
                the queue for the turn's end. */}
            {busy && canSteer ? (
              <RoundButton
                enabled
                filled={false}
                Icon={SendIcon}
                label={t("steerPrompt")}
                onPress={steer}
              />
            ) : null}
            {busy && !canSteer && onQueue !== undefined && hasDraft ? (
              <RoundButton
                enabled={canSend}
                filled={false}
                Icon={SendIcon}
                label={t("queue.prompt")}
                onPress={queue}
              />
            ) : null}
            <RoundButton {...action} />
          </>
        }
      />
    </View>
  );
};

// The 36pt round controls: a plain button keeps a 2pt transparent border
// around its content, so its box is 40pt to hold the circle, and 2pt of slop
// on each side reaches the 44pt touch target. The frame centres them on the
// text line.
const ROUND_BOX = "size-10 shrink-0";
const ROUND = "size-9 items-center justify-center rounded-full";
const ROUND_SLOP = 2;

type RoundButtonProps = {
  readonly enabled: boolean;
  /**
   * Drawn in the foreground colour when ready; by default only when
   * enabled, so a button with nothing to do is muted rather than dimmed and
   * never reads as ready.
   */
  readonly filled?: boolean;
  readonly Icon: LucideIcon;
  readonly iconSize?: number;
  readonly label: string;
  readonly hint?: string;
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
  readonly onPressOut?: () => void;
};

/** What the box says while dictating: a dead microphone, the clock, or that it transcribes. */
const useDictationLine = ({
  elapsedMs,
  noSignal,
  phase,
}: Pick<
  ReturnType<typeof useDictation>,
  "elapsedMs" | "noSignal" | "phase"
>): string => {
  const t = useTranslations("chat");
  if (noSignal) {
    return t("dictationNoSignal");
  }
  return phase === "recording"
    ? t("dictationListening", {
        elapsed: dictationClock(elapsedMs),
        limit: dictationClock(DICTATION_TOTAL_MAX_MS),
      })
    : t("dictationTranscribing");
};

/** One of the composer's round controls. */
const RoundButton = ({
  enabled,
  filled = enabled,
  Icon,
  iconSize = 18,
  label,
  hint,
  onPress,
  onLongPress,
  onPressOut,
}: RoundButtonProps) => {
  const ui = useUiColors();
  let color: string = ui.mutedForeground;
  if (filled) {
    color = ui.background;
  } else if (enabled) {
    color = ui.foreground;
  }
  return (
    <Button
      accessibilityHint={hint}
      accessibilityLabel={label}
      className={ROUND_BOX}
      delayLongPress={HOLD_TO_TALK_MS}
      disabled={!enabled}
      hitSlop={ROUND_SLOP}
      onLongPress={onLongPress}
      onPress={onPress}
      onPressOut={onPressOut}
      variant="plain"
    >
      <View className={`${ROUND} ${filled ? "bg-foreground" : "bg-secondary"}`}>
        <Icon color={color} size={iconSize} />
      </View>
    </Button>
  );
};

/** The message box as a Liquid Glass capsule. */
const GlassBox = ({ children }: React.PropsWithChildren) => (
  <GlassView glassEffectStyle="regular" isInteractive style={styles.glass}>
    {children}
  </GlassView>
);

/** What a composer notice is about. */
type NoticeOf = "dictation" | "file" | "send" | "steer";

/**
 * What the composer says went wrong: with a dictation, a file just added,
 * the last send, else the last steer.
 */
function useNoticeText({
  notice,
  dictationNotice,
  sendError,
  steerRefusal,
}: {
  notice: AttachmentNotice | undefined;
  dictationNotice: DictationNotice | undefined;
  sendError: SendRefusal | undefined;
  steerRefusal: ChatLocalRunSteerRefusal | undefined;
}): { readonly of: NoticeOf; readonly text: string } | undefined {
  const t = useTranslations("chat");
  const scanT = useTranslations("scan");
  const shareT = useTranslations("share");
  const refusalText = useSharedChatRefusalText();
  if (dictationNotice !== undefined) {
    const dictationText = {
      denied: t("dictationDenied"),
      failed: t("dictationFailed"),
      silent: t("dictationSilent"),
    } as const satisfies Record<DictationNotice, string>;
    return { of: "dictation", text: dictationText[dictationNotice] };
  }
  if (notice !== undefined) {
    const noticeText = {
      unsupported: t("unsupportedFileType"),
      "too-large": t("fileTooLarge", {
        maxSize: scanT("megabytes", { size: CHAT_CONTEXT_FILE_MAX_MEGABYTES }),
      }),
      "too-many": t("maxAttachmentsReached", { count: CHAT_FILES_PER_MESSAGE }),
      "read-failed": t("uploadFailed"),
      "pick-failed": t("pickFailed"),
      "scan-failed": scanT("failed"),
      "pdf-failed": scanT("pdfFailed"),
      "share-failed": shareT("unavailable"),
    } as const satisfies Record<AttachmentNotice, string>;
    return { of: "file", text: noticeText[notice] };
  }
  if (sendError !== undefined) {
    const sendErrorText = {
      failed: t("sendFailed"),
      "file-refused": t("sendFileRefused"),
      "file-not-anonymizable": t("sendFileNotAnonymizable"),
      "local-run-not-anonymizable": t("sendLocalRunNotAnonymizable"),
    } as const satisfies Record<Exclude<SendRefusal, object>, string>;
    return {
      of: "send",
      text:
        typeof sendError === "string"
          ? sendErrorText[sendError]
          : refusalText(sendError),
    };
  }
  if (steerRefusal !== undefined) {
    const steerRefusalText = {
      turn_not_running: t("steerRefused.turnNotRunning"),
      no_run: t("steerRefused.noRun"),
      harness_cannot_steer: t("steerRefused.cannotSteer"),
      run_full: t("steerRefused.runFull"),
      queued_message_changed: t("steerRefused.queuedMessageChanged"),
      not_taken: t("steerRefused.notTaken"),
    } as const satisfies Record<ChatLocalRunSteerRefusal, string>;
    return { of: "steer", text: steerRefusalText[steerRefusal] };
  }
  return undefined;
}

/**
 * A file in the composer: its size once read, or where it stands. An image
 * shows itself from the phone's own copy; any other file keeps its chip, as
 * does an image that could not be read or drawn.
 */
const DraftChip = ({
  attachment,
  onRemove,
}: {
  attachment: ChatAttachment;
  onRemove: () => void;
}) => {
  const t = useTranslations("chat");
  const scanT = useTranslations("scan");
  const [undrawn, setUndrawn] = useState(false);
  const { status } = attachment.state;
  const size = sizeInUnits(attachment.size ?? 0);
  const detail = {
    reading: t("attachmentReading"),
    failed: t("uploadFailed"),
    ready: scanT(size.unit, { size: size.value }),
  }[status];

  if (
    attachment.mimeType.startsWith("image/") &&
    status !== "failed" &&
    !undrawn
  ) {
    return (
      <ChatAttachmentPreviewCard
        badge={null}
        image={{ uri: attachment.uri }}
        name={attachment.name}
        onError={() => {
          setUndrawn(true);
        }}
        onRemove={onRemove}
        placeholder={undefined}
        size="draft"
        status={CHIP_STATUS[status]}
      />
    );
  }
  return (
    <ChatAttachmentChip
      detail={detail}
      mimeType={attachment.mimeType}
      name={attachment.name}
      onRemove={onRemove}
      status={CHIP_STATUS[status]}
    />
  );
};

const CHIP_STATUS = {
  reading: "busy",
  ready: "idle",
  failed: "failed",
} as const satisfies Record<
  ChatAttachment["state"]["status"],
  React.ComponentProps<typeof ChatAttachmentChip>["status"]
>;

const styles = StyleSheet.create({
  // Rounded to half the one-line bar (54pt), so one line reads as a capsule.
  glass: {
    borderRadius: 27,
  },
  chips: {
    // An image's card stands taller than a file's chip.
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingTop: 8,
  },
});

const useDictationEnabled = (): boolean => {
  const { state } = useSession();
  const session =
    state.status === "signed-in" ? (state.source.session() ?? null) : null;
  const [stored, setStored] = useState<{
    readonly enabled: boolean;
    readonly signInId: string;
  } | null>(null);
  useExternalSyncEffect(() => {
    if (session === null) {
      return undefined;
    }
    const guard = { cancelled: false };
    void (async () => {
      const outcome = await readDictationChoice(deviceAccountStore, session);
      if (!guard.cancelled && outcome.isOk()) {
        setStored({
          enabled: outcome.value.enabled,
          signInId: session.signInId,
        });
      }
    })();
    return () => {
      guard.cancelled = true;
    };
  }, [session]);
  return session !== null && stored?.signInId === session.signInId
    ? stored.enabled
    : true;
};

const composerAction = ({
  busy,
  canSend,
  canStop,
  dictation,
  dictationEnabled,
  hasDraft,
  onSend,
  onStop,
  t,
}: {
  busy: boolean;
  canSend: boolean;
  canStop: boolean;
  dictation: ReturnType<typeof useDictation>;
  dictationEnabled: boolean;
  hasDraft: boolean;
  onSend: () => void;
  onStop: () => void;
  t: ReturnType<typeof useTranslations<"chat">>;
}): RoundButtonProps => {
  if (dictation.phase !== "idle") {
    return {
      enabled: dictation.phase === "recording",
      Icon: CheckIcon,
      label: t("dictationFinish"),
      onPress: dictation.finish,
      onPressOut: dictation.release,
    };
  }
  if (busy) {
    return {
      enabled: canStop,
      Icon: SquareIcon,
      iconSize: 16,
      label: t("stop"),
      onPress: onStop,
    };
  }
  if (hasDraft || !dictationEnabled) {
    return {
      enabled: canSend,
      Icon: ArrowUpIcon,
      label: t("send"),
      onPress: onSend,
    };
  }
  return {
    enabled: true,
    filled: false,
    Icon: DictateIcon,
    label: t("dictate"),
    hint: t("dictateHoldHint"),
    onPress: dictation.start,
    onLongPress: dictation.hold,
    onPressOut: dictation.release,
  };
};

const useActiveTurnStopRegistration = (
  active: boolean,
  onStop: () => void,
): void => {
  const stopCurrentTurn = useLatestCallback(onStop);
  useExternalSyncEffect(() => {
    if (!active) {
      return undefined;
    }
    return registerActiveTurnStop(stopCurrentTurn);
  }, [active, stopCurrentTurn]);
};
