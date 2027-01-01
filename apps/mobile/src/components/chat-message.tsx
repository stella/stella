import { Suspense, use } from "react";
import type { PropsWithChildren } from "react";

import { panic } from "better-result";
import { useRouter } from "expo-router";
import { Share, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import type { ChatContextNotice } from "@stll/api-contract/chat-context-notice";
import type { ChatLocalRunNotice } from "@stll/api-contract/chat-local-run-notice";
import { threadPersonName } from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
import { MOBILE_REDIRECT_SCHEMES } from "@stll/api-contract/mobile-client";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import {
  AnswerIntent,
  AnswerSteps,
  AnswerSubagent,
} from "@/components/answer-steps";
import { SentAttachment } from "@/components/chat-attachment-preview";
import {
  LimitResetChoice,
  LimitResetMessage,
} from "@/components/chat-limit-reset";
import { ChatThreadPersonLine } from "@/components/chat-thread-person";
import { LocalRunRequestNotices } from "@/components/local-run-request-card";
import { MarkdownView } from "@/components/markdown-view";
import { useCan } from "@/components/role";
import {
  MessageCommentButton,
  MessageComments,
} from "@/components/thread-comments";
import { ThreadMatter } from "@/components/thread-matter";
import { ThreadSteps } from "@/components/thread-steps";
import { useChatFailureText } from "@/components/use-chat-failure-text";
import { APP_VARIANT } from "@/env";
import { FileCheckIcon, SaveIcon } from "@/icons.gen";
import { chatFailureStepsKey } from "@/state/chat-failure";
import { deliveredFileAction } from "@/state/chat-file-save";
import type { ChatFileDocument } from "@/state/chat-file-save";
import type { ChatEntry, ShownFile } from "@/state/chat-messages";
import {
  type LocalRunNoticeLine,
  localRunNoticeLines,
} from "@/state/local-run-notices";
import { plainText } from "@/state/markdown";
import { messageLongPressProps } from "@/state/message-long-press";
import { useUiColors } from "@/theme";

/**
 * One message. What the person wrote sits in a quiet bubble on the right,
 * under the files they attached, drawn from its markdown so a mention reads
 * as the chip of what it names; the assistant's answer runs the full width
 * as a document, its texts in order with a summary of each run of steps the
 * model took between them, under what its context left out, if anything,
 * and why it failed when it did. `uploading` marks the files of a message
 * still going up; `live` an answer still arriving, whose last run says the
 * step it is on; `onRetry` answers the message a failed answer was for again;
 * `onLongPress` opens what a message of the person's offers, such as editing it.
 * In a shared chat a message names who sent it, and an answer whom it answered.
 */
export const ChatMessage = ({
  entry,
  live = false,
  onLongPress,
  onRetry,
  uploading = false,
}: {
  entry: ChatEntry;
  live?: boolean;
  onLongPress?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  uploading?: boolean;
}) => {
  if (entry.role === "user") {
    return (
      <UserMessage onLongPress={onLongPress}>
        {entry.author === undefined ? null : (
          <ChatThreadPersonLine person={entry.author} />
        )}
        {keyedFiles(entry.files).map(({ file, key }) => (
          <SentAttachment
            file={file}
            key={key}
            onLongPress={onLongPress}
            status={uploading ? "busy" : "idle"}
          />
        ))}
        {entry.text === "" ? null : (
          <View className="bg-secondary max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2.5">
            <MarkdownView markdown={entry.text} variant="message" />
          </View>
        )}
      </UserMessage>
    );
  }

  const last = entry.blocks.at(-1);
  return (
    <View className="gap-2.5 py-1">
      {entry.contextNotice === null ? null : (
        <ContextNotice notice={entry.contextNotice} />
      )}
      {entry.blocks.map((block) => {
        switch (block.type) {
          case "text":
            return (
              <MarkdownView
                key={`text:${block.key}`}
                markdown={block.markdown}
              />
            );
          case "intent":
            return (
              <AnswerIntent key={`intent:${block.key}`} text={block.text} />
            );
          case "steps":
            return (
              <AnswerSteps
                block={block}
                key={`steps:${block.key}`}
                live={live && block === last}
              />
            );
          case "subagent":
            return <AnswerSubagent block={block} key={block.key} />;
          case "asked":
            return <AnsweredQuestions block={block} key={block.key} />;
          case "steered":
            return <SteeredMessage key={block.key} text={block.text} />;
          default:
            block satisfies never;
            return panic("Unhandled answer block");
        }
      })}
      {keyedFiles(entry.files).map(({ file, key }) => (
        <DeliveredFile file={file} key={`file:${key}`} />
      ))}
      {entry.answeredFromVersion === undefined ? null : (
        <AnsweredFromVersion version={entry.answeredFromVersion} />
      )}
      {entry.failure === undefined ? null : (
        <FailedAnswer
          answerParts={entry.answerParts}
          failure={entry.failure}
          harness={entry.failureHarness}
          provider={entry.failureProvider}
          limitResetsAt={entry.limitResetsAt}
          onRetry={onRetry}
        />
      )}
      {entry.localRunNotices === undefined ? null : (
        <LocalRunNotices live={live} notices={entry.localRunNotices} />
      )}
      {entry.localRunSilent === undefined ? null : <LocalRunSilence />}
      {entry.unansweredRequests === undefined ? null : (
        <LocalRunRequestNotices reasons={entry.unansweredRequests} />
      )}
      {entry.ranOnModel === undefined ? null : (
        <RanOnModel model={entry.ranOnModel} />
      )}
      {entry.author === undefined ? null : (
        <AnswerAttribution person={entry.author} />
      )}
      {live ? null : (
        <View className="flex-row gap-4">
          {entry.text === "" ? null : <ShareAnswer text={entry.text} />}
          <MessageCommentButton messageId={entry.id} />
        </View>
      )}
      {live ? null : <MessageComments messageId={entry.id} />}
    </View>
  );
};

/**
 * A file an answer delivered: it opens as a sent one does, and saves to a
 * matter; once saved, it names the matter and opens the document there.
 */
const DeliveredFile = ({ file }: { file: ShownFile }) =>
  file.fileId === null ? (
    <DeliveredFileRow documents={null} file={file} />
  ) : (
    <Suspense fallback={<DeliveredFileRow documents={null} file={file} />}>
      <StoredDeliveredFile file={file} />
    </Suspense>
  );

const StoredDeliveredFile = ({ file }: { file: ShownFile }) => {
  const thread = use(ThreadSteps) ?? panic("A delivered file needs its thread");
  return (
    <DeliveredFileRow
      documents={use(thread.fileDocuments.read().documents)}
      file={file}
    />
  );
};

const DeliveredFileRow = ({
  documents,
  file,
}: {
  documents: readonly ChatFileDocument[] | null;
  file: ShownFile;
}) => {
  const matterId = use(ThreadMatter);
  const action = deliveredFileAction({
    canSave: useCan({ entity: ["create"] }),
    documents,
    fileId: file.fileId,
  });
  return (
    <View className="self-start">
      <View className="flex-row items-center gap-1">
        <SentAttachment file={file} />
        <DeliveredFileButton
          action={action}
          matterId={matterId}
          name={file.name}
        />
      </View>
      {action.type === "open" ? (
        <Text variant="caption">{action.document.workspaceName}</Text>
      ) : null}
    </View>
  );
};

const DeliveredFileButton = ({
  action,
  matterId,
  name,
}: {
  action: ReturnType<typeof deliveredFileAction>;
  matterId: string | undefined;
  name: string;
}) => {
  const t = useTranslations("fileParts");
  const documentText = useTranslations("document");
  const ui = useUiColors();
  const router = useRouter();
  const thread = use(ThreadSteps) ?? panic("A delivered file needs its thread");
  const fileName = name || t("unnamed");
  switch (action.type) {
    case "none":
      return null;
    case "open": {
      const { entityId, workspaceId } = action.document;
      return (
        <Button
          accessibilityLabel={documentText("openPart", { fileName })}
          icon={<FileCheckIcon color={ui.mutedForeground} size={18} />}
          onPress={() => {
            router.push({
              pathname: "/document/[workspaceId]/[entityId]",
              params: { workspaceId, entityId },
            });
          }}
          size="icon"
          variant="ghost"
        />
      );
    }
    case "save":
      return (
        <Button
          accessibilityLabel={t("saveNamed", { fileName })}
          icon={<SaveIcon color={ui.mutedForeground} size={18} />}
          onPress={() => {
            router.push({
              pathname: "/chat-file/save",
              params: {
                fileId: action.fileId,
                name,
                threadId: thread.threadId,
                ...(matterId === undefined ? {} : { matterId }),
              },
            });
          }}
          size="icon"
          variant="ghost"
        />
      );
    default:
      action satisfies never;
      return panic("Unhandled delivered file action");
  }
};

/** Under an answer in a shared chat: whom it answered. */
const AnswerAttribution = ({ person }: { person: ChatThreadPerson }) => {
  const t = useTranslations("chat.share");
  const common = useTranslations("common");
  const name = threadPersonName(person) ?? common("formerMember");
  return <Text variant="caption">{t("answering", { name })}</Text>;
};

/**
 * A message of the person's on the right; a long press, or the screen
 * reader's action of the same name, opens what it offers.
 */
const UserMessage = ({
  children,
  onLongPress,
}: PropsWithChildren<{
  onLongPress: (() => void) | undefined;
}>) => {
  const t = useTranslations("chat");
  if (onLongPress === undefined) {
    return <View className="items-end gap-1.5">{children}</View>;
  }
  return (
    <Button
      className="items-end gap-1.5"
      variant="plain"
      {...messageLongPressProps(onLongPress, t("edit.action"))}
    >
      {children}
    </Button>
  );
};

/**
 * Why an answer failed (for a usage limit, when it resets), where to fix it
 * when that is in stella desktop, and a way to ask again when the thread
 * offers one. The thread's latest answer stopped by a limit also offers to
 * continue by itself, or notify, once the limit resets.
 */
const FailedAnswer = ({
  answerParts,
  failure,
  harness,
  limitResetsAt,
  onRetry,
  provider,
}: {
  answerParts: ChatEntry["answerParts"];
  failure: AIErrorKind;
  harness: ChatEntry["failureHarness"];
  limitResetsAt: string | undefined;
  onRetry: (() => void) | undefined;
  provider: string | undefined;
}) => {
  const t = useTranslations("chat");
  const { reason, whereToChange } = useChatFailureText()({
    answerParts,
    failure,
    harness,
    provider,
  });
  const steps = chatFailureStepsKey(failure);
  return (
    <View className="items-start gap-2">
      {limitResetsAt === undefined ? (
        <Text variant="error">{reason}</Text>
      ) : (
        <LimitResetMessage resetsAt={limitResetsAt} />
      )}
      {steps === null ? null : (
        <Text variant="caption">{t(`localRun.${steps}`)}</Text>
      )}
      {whereToChange === null ? null : (
        <Text variant="caption">{whereToChange}</Text>
      )}
      {onRetry === undefined ? null : (
        <Button onPress={onRetry} variant="outline">
          {t("resend")}
        </Button>
      )}
      {limitResetsAt === undefined || onRetry === undefined ? null : (
        <LimitResetChoice />
      )}
    </View>
  );
};

/** The model a coding agent's answer ran on after the harness rerouted it. */
const RanOnModel = ({ model }: { model: string }) => {
  const t = useTranslations("chat");
  return <Text variant="caption">{t("localRun.ranOnModel", { model })}</Text>;
};

/**
 * A message the person sent while a coding agent worked, inside the answer
 * where the agent took it, as their own words rather than a step.
 */
const SteeredMessage = ({ text }: { text: string }) => {
  const t = useTranslations("chat");
  return (
    <View className="bg-secondary gap-1 rounded-lg px-2.5 py-2">
      <Text variant="caption">{t("localRun.steered")}</Text>
      <Text>{text}</Text>
    </View>
  );
};

/**
 * Questions the person answered, where the answer asked them: each with the
 * options or words they gave it, then their words to all of them together.
 */
const AnsweredQuestions = ({
  block,
}: {
  block: Extract<ChatEntry["blocks"][number], { type: "asked" }>;
}) => {
  const t = useTranslations("chat");
  return (
    <View className="bg-secondary gap-2 rounded-lg px-2.5 py-2">
      {block.questions.map(({ answers, key, question, secret }) => (
        <View className="gap-1" key={key}>
          <Text variant="caption">{question}</Text>
          {secret === true && answers.length > 0 ? (
            <Text>{t("secretAnswer")}</Text>
          ) : (
            answers.map((answer) => <Text key={answer}>{answer}</Text>)
          )}
        </View>
      ))}
      {block.reply === null ? null : <Text>{block.reply}</Text>}
    </View>
  );
};

/** A day in a notice, as the web shows it. */
const NOTICE_DAY_FORMAT = {
  dateStyle: "medium",
} as const satisfies Intl.DateTimeFormatOptions;

/**
 * What the run on the person's computer said about itself while it went on,
 * as quiet captions in the words the web uses. A change is announced
 * politely, never as an alert.
 */
const LocalRunNotices = ({
  live,
  notices,
}: {
  live: boolean;
  notices: readonly ChatLocalRunNotice[];
}) => {
  const t = useTranslations("chat");
  const format = useFormatter();
  const day = (instant: string) =>
    format.dateTime(new Date(instant), NOTICE_DAY_FORMAT);
  const text = (line: LocalRunNoticeLine) => {
    if ("values" in line) {
      return t(line.message, line.values);
    }
    if ("days" in line) {
      return t(line.message, {
        from: day(line.days.from),
        until: day(line.days.until),
      });
    }
    return t(line.message);
  };
  return (
    <View accessibilityLiveRegion="polite" className="gap-1">
      {localRunNoticeLines(notices, live).map((line) => (
        <Text key={line.id} variant="caption">
          {text(line)}
        </Text>
      ))}
    </View>
  );
};

/** The run's agent has not been heard from for a while, as the web says it. */
const LocalRunSilence = () => {
  const t = useTranslations("chat");
  return (
    <Text accessibilityLiveRegion="polite" variant="caption">
      {t("localRun.notices.silent")}
    </Text>
  );
};

/** The earlier version the answer went by, as the web says it. */
const AnsweredFromVersion = ({ version }: { version: number }) => {
  const t = useTranslations("chat");
  return (
    <Text variant="caption">
      {t("answeredFromVersion", { version: String(version) })}
    </Text>
  );
};

/** What the answer's context left out, in the words the web uses. */
const ContextNotice = ({ notice }: { notice: ChatContextNotice }) => {
  const t = useTranslations("chat");
  switch (notice.type) {
    case "history-trimmed":
      return <Text variant="caption">{t("historyTrimmed")}</Text>;
    case "session-not-resumed":
      return <Text variant="caption">{t("localRun.sessionNotResumed")}</Text>;
    default:
      notice satisfies never;
      return panic("Unhandled context notice");
  }
};

/**
 * Hands a finished answer to the system's share sheet, which copies it too,
 * as the text a person reads: each mention as its name, no markdown.
 */
const ShareAnswer = ({ text }: { text: string }) => {
  const t = useTranslations("chat");
  const matterId = use(ThreadMatter);
  return (
    <Button
      className="self-start"
      onPress={() => {
        const message = plainText(text, {
          appScheme: MOBILE_REDIRECT_SCHEMES[APP_VARIANT],
          matterId,
        });
        void Share.share({ message });
      }}
      size="inline"
      variant="muted"
    >
      <Text variant="caption">{t("shareAnswer")}</Text>
    </Button>
  );
};

/** Each file with a key that tells apart two files of the same name. */
function keyedFiles(files: readonly ShownFile[]) {
  const seen = new Map<string, number>();
  return files.map((file) => {
    const earlier = seen.get(file.name) ?? 0;
    seen.set(file.name, earlier + 1);
    return { file, key: `${file.name}#${String(earlier)}` };
  });
}
