import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import * as WebBrowser from "expo-web-browser";
import { AccessibilityInfo, Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import { BROWSER_CONTROL_TOOL_NAME } from "@stll/api-contract/browser-control";
import {
  ASK_USER_SELECTION,
  type AskUserOutput,
  type AskUserQuestion,
  askUserSelectionOf,
} from "@stll/api-contract/chat-ask-user";
import {
  answersInOwnWords as askUserAnswersInOwnWords,
  askUserAnswersOf,
  type AskUserDraft,
  askUserDraftOf,
  askUserOptionsOf,
  initialAskUserDrafts,
  pickAllAskUserOptions,
  pickAskUserOption,
} from "@stll/api-contract/chat-ask-user-draft";
import {
  answersInOwnWords,
  canSubmitLocalRunAnswers,
  type ChatLocalRunQuestion,
  EMPTY_LOCAL_RUN_QUESTION_DRAFT,
  localRunAnswerOf,
  localRunAnswersOf,
  localRunPickedOptionsOf,
  type LocalRunQuestionDraft,
  type LocalRunQuestionPause,
  toggleLocalRunOption,
  unsentOwnWords,
} from "@stll/api-contract/chat-local-run-question";
import {
  localRunProposedPlan,
  localRunToolView,
} from "@stll/api-contract/chat-local-run-steps";
import { externalMcpConnectorSlugOf } from "@stll/api-contract/chat-tool-grants";
import { getApprovalInputRows } from "@stll/api-contract/chat-tool-input-rows";
import { createUnsentWords } from "@stll/api-contract/chat-unsent-words";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import {
  useAskedToolTitle,
  useLocalRunSubtitleText,
} from "@/components/local-run-subtitle";
import { useThreadDrafts } from "@/components/thread-drafts";
import { ThreadMatter } from "@/components/thread-matter";
import { useTextStart } from "@/components/use-text-start";
import { useToolGrant } from "@/components/use-tool-grant";
import {
  useWaitingCallRead,
  WAITING_CALL_RETRY_LIMIT_MS,
  type WaitingCallRead,
} from "@/components/use-waiting-call-read";
import { WriteFailureNotice } from "@/components/write-failure";
import { platformTimer, type Timer } from "@/connection/deadline";
import type { AccessTokenSource } from "@/connection/session";
import { SquareCheckIcon, SquareIcon } from "@/icons.gen";
import { compileDraftDocument } from "@/state/chat-documents";
import {
  allowedWithGrant,
  askCardDrafts,
  draftsOfAsk,
  grantableApproval,
  pendingInputKey,
  questionCardPicks,
  unsentStepWords,
} from "@/state/chat-pending-input";
import type {
  AskDrafts,
  ElsewhereReason,
  PendingAnswer,
  PendingApproval,
  PendingDocument,
  PendingInput,
} from "@/state/chat-pending-input";
import { chatWebUrl } from "@/state/chat-references";
import { cancelChatTurn } from "@/state/chat-stream";
import { useUiColors } from "@/theme";

/**
 * Sends the answer to what a turn waits for. `onNotTaken` runs when the turn
 * did not take it, or left before saying so, also once the card is gone.
 */
export type AnswerPendingInput = (
  answer: PendingAnswer,
  onNotTaken?: () => void,
) => void;

/** Why the card's last answer did not continue the turn. */
export type InputNotice = "failed" | "alreadyAnswered";

/**
 * What a paused turn waits for, answered from the phone: the calls it asks
 * to run (allowed once, for the conversation, always, or denied), the
 * model's clarifying questions, the drafts it wrote, which the phone
 * compiles. A step only another place can take says which place and why; one
 * nothing can take any more offers to stop the turn. `busy` holds the card
 * while an answer is on its way.
 */
export const ChatInputCard = ({
  busy,
  notice,
  onAnswer,
  onRefresh,
  pending,
  source,
  threadId,
  turnId,
}: {
  busy: boolean;
  notice: InputNotice | undefined;
  onAnswer: AnswerPendingInput;
  onRefresh: () => Promise<boolean>;
  pending: PendingInput | null;
  source: AccessTokenSource;
  threadId: string;
  /** The turn that waits, or `null` when the thread has none working. */
  turnId: string | null;
}) => {
  const t = useTranslations("chat");
  const link = useTranslations("link");
  const matterId = use(ThreadMatter);
  const [refreshing, startRefresh] = useTransition();
  const refresh = () => {
    startRefresh(async () => {
      if (!(await onRefresh())) {
        Alert.alert(t("threadLoadFailed"));
      }
    });
  };
  const stop = (waitingTurnId: string) => {
    startRefresh(async () => {
      const stopped = await cancelChatTurn({
        fetch,
        source,
        threadId,
        turnId: waitingTurnId,
      });
      if (Result.isError(stopped)) {
        Alert.alert(t("stopFailed"));
        return;
      }
      if (!(await onRefresh())) {
        Alert.alert(t("threadLoadFailed"));
      }
    });
  };
  if (pending === null) {
    return notice === "alreadyAnswered" ? (
      <Text variant="caption">{t("alreadyAnswered")}</Text>
    ) : null;
  }
  if (pending.type === "elsewhere") {
    const openChat = async () => {
      const session = source.session();
      if (!session) {
        refresh();
        return;
      }
      const opened = await Result.tryPromise(
        async () =>
          await WebBrowser.openBrowserAsync(
            chatWebUrl({ issuer: session.issuer, matterId, threadId }),
          ),
      );
      if (Result.isError(opened)) {
        Alert.alert(link("openFailed"));
      }
    };
    return (
      <View className="border-border bg-card gap-3 rounded-xl border p-3">
        {notice === "alreadyAnswered" ? (
          <Text variant="caption">{t("alreadyAnswered")}</Text>
        ) : null}
        <Text>{t(ELSEWHERE_NOTES[pending.reason])}</Text>
        <DecisionBar
          cancel={
            <Button
              disabled={busy || refreshing}
              loading={refreshing}
              onPress={refresh}
              size="sm"
              variant="outline"
            >
              {t("refreshChat")}
            </Button>
          }
          main={
            pending.reason === "computer" && turnId !== null ? (
              <Button
                disabled={busy || refreshing}
                loading={refreshing}
                onPress={() => {
                  stop(turnId);
                }}
                size="sm"
              >
                {t("stop")}
              </Button>
            ) : (
              (pending.reason === "review" || pending.reason === "other") && (
                <Button
                  disabled={busy || refreshing}
                  onPress={() => {
                    void openChat();
                  }}
                  size="sm"
                >
                  {t("openChatWeb")}
                </Button>
              )
            )
          }
        />
      </View>
    );
  }
  return (
    <View className="border-border bg-card gap-3 rounded-xl border p-3">
      {notice === "alreadyAnswered" ? (
        // An earlier pause was answered already; this is the one after it.
        <Text variant="caption">{t("alreadyAnswered")}</Text>
      ) : null}
      <StepsCard
        busy={busy}
        // A new pause starts with nothing entered; the same one keeps it.
        key={pendingInputKey(pending)}
        onAnswer={onAnswer}
        pending={pending}
        source={source}
        threadId={threadId}
      />
      {notice === "failed" ? (
        <Text variant="error">{t("answerSendFailed")}</Text>
      ) : null}
    </View>
  );
};

/** Where each step only another place takes is finished, and why. */
const ELSEWHERE_NOTES = {
  browser: "elsewhereBrowser",
  secret: "elsewhereSecret",
  computer: "elsewhereComputer",
  connector: "elsewhereConnector",
  other: "elsewhereUnreadable",
  review: "elsewhereReview",
} as const satisfies Record<ElsewhereReason, string>;

/**
 * The steps of one model turn, answered together as the server takes them:
 * each call it asks to run, its clarifying questions (option chips, several
 * on a multiple-choice question with Select all, or the person's own words),
 * and the drafts it wrote, which the phone compiles as it answers. A lone
 * approval is answered with its button; a lone draft is compiled and sent
 * as soon as the card shows it, as the web settles one; anything else goes
 * with Submit once every step has its answer.
 */
export const StepsCard = ({
  timer = platformTimer,
  ...props
}: StepsCardProps & { timer?: Timer }) => {
  const { approvals } = props.pending;
  const { readInTime } = useWaitingCallRead(props);
  const [reads] = useState(async () =>
    Object.fromEntries(
      await Promise.all(
        approvals
          .filter(isServiceCall)
          .map(
            async ({ call, interruptId, toolName }) =>
              [
                interruptId,
                await readInTime({ toolCallId: call.id, toolName }, timer),
              ] as const,
          ),
      ),
    ),
  );
  return approvals.some(isServiceCall) ? (
    <Suspense fallback={<StepsWaiting approvals={approvals} />}>
      <ReadSteps {...props} reads={reads} timer={timer} />
    </Suspense>
  ) : (
    <StepsForm {...props} firstReads={{}} timer={timer} />
  );
};

type StepsCardProps = {
  busy: boolean;
  onAnswer: AnswerPendingInput;
  pending: Extract<PendingInput, { type: "steps" }>;
  source: AccessTokenSource;
  threadId: string;
};

const isServiceCall = ({ toolName }: PendingApproval) =>
  externalMcpConnectorSlugOf(toolName) !== null;

/** What the card asks, before it can say what each answer does. */
const StepsWaiting = ({
  approvals,
}: {
  approvals: readonly PendingApproval[];
}) => (
  <View className="gap-4">
    {approvals.map((approval) => (
      <ApprovalHeading approval={approval} key={approval.interruptId} />
    ))}
    <Loader size="sm" />
  </View>
);

type WaitingCallReads = Readonly<Record<string, WaitingCallRead>>;

type StepsReading = {
  reads: WaitingCallReads;
  /** The person's newest try to have a call read again, while it runs. */
  retry: symbol | null;
};

const ReadSteps = ({
  reads,
  ...props
}: StepsCardProps & { reads: Promise<WaitingCallReads>; timer: Timer }) => (
  <StepsForm {...props} firstReads={use(reads)} />
);

/**
 * The card once it knows what to offer. Its buttons then stay in place: while
 * the person has a call read again the whole card waits without a button, and
 * then draws them all at once. What was answered and typed is kept.
 */
const StepsForm = ({
  busy,
  firstReads,
  onAnswer,
  pending,
  source,
  threadId,
  timer,
}: StepsCardProps & { firstReads: WaitingCallReads; timer: Timer }) => {
  const t = useTranslations("chat");
  const { approvals, asks, documents } = pending;
  const [allowed, setAllowed] = useState<Readonly<Record<string, boolean>>>({});
  const { readInTime } = useWaitingCallRead({ source, threadId });
  const [{ reads, retry }, setReading] = useState<StepsReading>({
    reads: firstReads,
    retry: null,
  });
  const waiting = retry !== null;
  const readAgain = async ({
    call,
    interruptId,
    toolName,
  }: PendingApproval) => {
    const started = Symbol("retry");
    setReading((current) => ({ ...current, retry: started }));
    const read = await readInTime(
      { toolCallId: call.id, toolName },
      timer,
      WAITING_CALL_RETRY_LIMIT_MS,
    );
    setReading((current) =>
      current.retry === started
        ? { reads: { ...current.reads, [interruptId]: read }, retry: null }
        : current,
    );
  };
  const shown = Object.entries(reads).flatMap(([id, read]) =>
    read?.type === "kept" ? [id] : [],
  );
  const coverable = approvals.flatMap((approval) =>
    isServiceCall(approval) &&
    offersGrant(approval, reads[approval.interruptId])
      ? [approval.interruptId]
      : [],
  );
  const [drafts, setDrafts] = useState<AskDrafts>(() =>
    Object.fromEntries(
      asks.map(({ interruptId, questions }) => [
        interruptId,
        initialAskUserDrafts(questions),
      ]),
    ),
  );
  const asked = asks.flatMap(({ interruptId, questions }) => {
    const answers = askUserAnswersOf(
      questions,
      draftsOfAsk(drafts, interruptId),
    );
    return answers === null ? [] : [[interruptId, { answers }] as const];
  });
  const decided = approvals.every(({ interruptId }) =>
    Object.hasOwn(allowed, interruptId),
  );
  const complete = decided && asked.length === asks.length;
  const loneApproval = approvals.length === 1 && asks.length === 0;
  const markSent = useKeepUnsentWords(unsentStepWords(asks, drafts));
  // A message that answers the questions takes the options picked here too.
  useExternalSyncEffect(() => {
    const unshare = asks.map(({ interruptId }) =>
      askCardDrafts.share(interruptId, draftsOfAsk(drafts, interruptId)),
    );
    return () => {
      for (const stop of unshare) {
        stop();
      }
    };
  }, [asks, drafts]);

  const send = (decisions: Readonly<Record<string, boolean>>) => {
    onAnswer(
      {
        type: "steps",
        allowed: decisions,
        shown,
        asked: Object.fromEntries<AskUserOutput>(asked),
        documents: compiledDocuments(documents, t("documentFailed")),
      },
      markSent(),
    );
  };
  const decide = (decisions: Readonly<Record<string, boolean>>) => {
    if (loneApproval) {
      send(decisions);
      return;
    }
    setAllowed(decisions);
  };

  // A turn that only waits for its drafts asks the person nothing: they are
  // compiled and sent at once.
  const sendDrafts = useLatestCallback(() => {
    send({});
  });
  const onlyDrafts = approvals.length === 0 && asks.length === 0;
  useExternalSyncEffect(() => {
    if (onlyDrafts) {
      sendDrafts();
    }
  }, [onlyDrafts, sendDrafts]);

  return (
    <View className="gap-4">
      {approvals.map((approval) => (
        <ApprovalRow
          approval={approval}
          busy={busy}
          decision={
            Object.hasOwn(allowed, approval.interruptId)
              ? allowed[approval.interruptId]
              : undefined
          }
          key={approval.interruptId}
          onDecide={(approved) => {
            decide({ ...allowed, [approval.interruptId]: approved });
          }}
          onGranted={() => {
            // The grant lands after a request, while other approvals may
            // have been decided: it is applied to the decisions as they are
            // now, never to the ones it started from.
            const granted = (current: Readonly<Record<string, boolean>>) =>
              allowedWithGrant(
                approvals,
                { ...current, [approval.interruptId]: true },
                approval.toolName,
                coverable,
              );
            if (loneApproval) {
              send(granted({}));
              return;
            }
            setAllowed(granted);
          }}
          onReadAgain={() => {
            void readAgain(approval);
          }}
          read={reads[approval.interruptId] ?? null}
          source={source}
          threadId={threadId}
          waiting={waiting}
        />
      ))}
      {waiting ? <Loader size="sm" /> : null}
      {waiting || asks.length === 0 ? null : (
        <Text variant="label">{t("questionTitle")}</Text>
      )}
      {(waiting ? [] : asks).flatMap(({ interruptId, questions }) =>
        questions.map((question, index) => (
          <AskUserField
            busy={busy}
            draft={askUserDraftOf(draftsOfAsk(drafts, interruptId), index)}
            // A question is answered by its place in its ask.
            key={`${interruptId}:${String(index)}`}
            onChange={(next) => {
              setDrafts((current) => {
                const ask = draftsOfAsk(current, interruptId);
                return {
                  ...current,
                  [interruptId]: {
                    ...ask,
                    [index]: next(askUserDraftOf(ask, index)),
                  },
                };
              });
            }}
            question={question}
          />
        )),
      )}
      {documents.map(({ input, interruptId }) => (
        <Text key={interruptId} variant="caption">
          {`${t("documentPreparing")}: ${input.name}`}
        </Text>
      ))}
      {/* A lone approval is answered with its buttons; drafts alone are sent
          as the card shows, and Submit sends them again after a failure. */}
      {waiting || loneApproval ? null : (
        <Button
          className="self-start"
          disabled={busy || !complete}
          loading={busy}
          onPress={() => {
            send(allowed);
          }}
          size="sm"
        >
          {t("submitAnswers")}
        </Button>
      )}
    </View>
  );
};

/** Each draft compiled as the web compiles it, by its interrupt. */
export const compiledDocuments = (
  documents: readonly PendingDocument[],
  failedMessage: string,
): Record<string, unknown> =>
  Object.fromEntries(
    documents.map(({ input, interruptId }) => [
      interruptId,
      compileDraftDocument(input, failedMessage),
    ]),
  );

/** One of the model's questions: its option chips, or the person's own words. */
const AskUserField = ({
  busy,
  draft,
  onChange,
  question,
}: {
  busy: boolean;
  draft: AskUserDraft;
  onChange: (next: (draft: AskUserDraft) => AskUserDraft) => void;
  question: AskUserQuestion;
}) => {
  const t = useTranslations("chat");
  const options = askUserOptionsOf(question);
  const ownWords = askUserAnswersInOwnWords(question, draft);
  const multiple = askUserSelectionOf(question) === ASK_USER_SELECTION.multiple;

  return (
    <View className="gap-2">
      <Text>{question.question}</Text>
      {question.reason === "" ? null : (
        <Text variant="caption">{question.reason}</Text>
      )}
      {multiple && !ownWords ? (
        <Text variant="caption">{t("questionChooseSeveral")}</Text>
      ) : null}
      {ownWords ? (
        <View className="gap-2">
          <Input
            accessibilityLabel={question.question}
            disabled={busy}
            onChangeText={(text) => {
              onChange((current) => ({ ...current, text }));
            }}
            placeholder={t("questionPlaceholder")}
            size="sm"
            value={draft.text}
          />
          {options.length > 0 ? (
            <Button
              className="self-start"
              disabled={busy}
              onPress={() => {
                onChange((current) => ({ ...current, ownWords: false }));
              }}
              size="sm"
              variant="muted"
            >
              {t("questionShowOptions")}
            </Button>
          ) : null}
        </View>
      ) : (
        <View className="flex-row flex-wrap gap-2">
          {options.map((option) => (
            <Button
              accessibilityRole={multiple ? "checkbox" : "radio"}
              accessibilityState={{ checked: draft.picked.includes(option) }}
              disabled={busy}
              key={option}
              onPress={() => {
                onChange((current) =>
                  pickAskUserOption(question, current, option),
                );
              }}
              selected={draft.picked.includes(option)}
              size="sm"
              variant="outline"
            >
              {option}
            </Button>
          ))}
          {multiple ? (
            <Button
              disabled={busy}
              onPress={() => {
                onChange((current) => pickAllAskUserOptions(question, current));
              }}
              size="sm"
              variant="muted"
            >
              {t("questionSelectAll")}
            </Button>
          ) : null}
          <Button
            disabled={busy}
            onPress={() => {
              onChange((current) => ({ ...current, ownWords: true }));
            }}
            size="sm"
            variant="muted"
          >
            {t("questionOwnWords")}
          </Button>
        </View>
      )}
    </View>
  );
};

type ApprovalRowProps = {
  approval: PendingApproval;
  busy: boolean;
  decision: boolean | undefined;
  onDecide: (approved: boolean) => void;
  onGranted: () => void;
  onReadAgain: () => void;
  /** What the server says of a call to a connected service. */
  read: WaitingCallRead;
  source: AccessTokenSource;
  threadId: string;
  /** The card waits: only what the call is stays on screen. */
  waiting: boolean;
};

/** Whether a stored approval may answer the call: a connected service's only
 *  where the server says it would store one. */
const offersGrant = (
  approval: PendingApproval,
  read: WaitingCallRead | undefined,
): boolean =>
  grantableApproval(approval.toolName) &&
  (!isServiceCall(approval) || (read?.grantCovers ?? "nothing") !== "nothing");

const ApprovalHeading = ({ approval }: { approval: PendingApproval }) => {
  const t = useTranslations("chat");
  const askedToolTitle = useAskedToolTitle();
  return (
    <View className="gap-0.5">
      <Text variant="label">{t("approvalTitle")}</Text>
      <Text variant="caption">
        {askedToolTitle({ name: approval.toolName, input: approval.input })}
      </Text>
    </View>
  );
};

/**
 * One call to allow or deny: what it is, what it was given, and the
 * answers the web offers. A tool a stored grant may cover is also allowed
 * for the conversation or always; the grant is stored first, and the call
 * is allowed once the server has it. A browser command says where it runs.
 */
const ApprovalRow = ({
  approval,
  busy,
  decision,
  onDecide,
  onGranted,
  onReadAgain,
  read,
  source,
  threadId,
  waiting,
}: ApprovalRowProps) => {
  const t = useTranslations("chat");
  const localRunSubtitleText = useLocalRunSubtitleText();
  const { failure, grant, granting } = useToolGrant({
    onGranted,
    source,
    threadId,
  });
  const rowOptions = {
    emptyLabel: t("inputEmpty"),
    input: read?.type === "kept" ? read.input : approval.input,
    requestLabel: t("inputRequest"),
    toolName: approval.toolName,
  };
  // A step a coding agent asks about on the person's computer reads as its
  // row does: its kind, and the command, file or search it is about.
  const local = localRunToolView({
    name: approval.toolName,
    input: approval.input,
    output: undefined,
  });
  const localAbout =
    local === null
      ? null
      : (localRunProposedPlan({
          name: approval.toolName,
          input: approval.input,
        }) ?? localRunSubtitleText(local.subtitle));
  // A credential-backed call sends exactly these arguments once approved, so
  // the phone shows every one in full, as the web does. A coding agent's
  // step that names what it is about needs no rows; one that names nothing
  // (a subagent without a description) still shows what it was given.
  const rows = (() => {
    if (local !== null && localAbout !== null && localAbout !== "") {
      return [];
    }
    return getApprovalInputRows(rowOptions);
  })();
  // A call is allowed only once the card shows what it sends.
  const unread = isServiceCall(approval) && read === null;
  const held = busy || granting !== undefined;
  const allowHeld = held || unread;

  // The row stays mounted, so a choice on its way to the server goes on.
  if (waiting) {
    return <ApprovalHeading approval={approval} />;
  }
  return (
    <View className="gap-2">
      <ApprovalHeading approval={approval} />
      {localAbout === null || localAbout === "" ? null : (
        <Text selectable>{localAbout}</Text>
      )}
      {read?.type === "kept" && read.placeholders === "some" ? (
        <Text variant="caption">
          {t("approvalPlaceholders", { placeholder: "[PERSON_1]" })}
        </Text>
      ) : null}
      {unread ? (
        <ReadAgain onReadAgain={onReadAgain} />
      ) : (
        rows.map((row) => (
          <View className="gap-0.5" key={row.key}>
            <Text variant="caption">{row.label}</Text>
            <Text selectable>{row.value}</Text>
          </View>
        ))
      )}
      {approval.toolName === BROWSER_CONTROL_TOOL_NAME ? (
        <Text variant="caption">{t("approvalBrowserNote")}</Text>
      ) : null}
      <DecisionBar
        footer
        cancel={
          <Button
            disabled={held}
            onPress={() => {
              onDecide(false);
            }}
            selected={decision === false}
            size="sm"
            variant="outline"
          >
            {t("approvalDeny")}
          </Button>
        }
        main={
          <Button
            disabled={allowHeld}
            onPress={() => {
              onDecide(true);
            }}
            selected={decision === true}
            size="sm"
            variant={decision === undefined ? "default" : "outline"}
          >
            {t("approvalAllowOnce")}
          </Button>
        }
        others={
          offersGrant(approval, read)
            ? [
                <Button
                  key="conversation"
                  disabled={allowHeld}
                  loading={granting === "conversation"}
                  onPress={() => {
                    void grant(approval.toolName, "conversation");
                  }}
                  size="sm"
                  variant="outline"
                >
                  {t("approvalAllowInConversation")}
                </Button>,
                <Button
                  key="always"
                  disabled={allowHeld}
                  loading={granting === "always"}
                  onPress={() => {
                    void grant(approval.toolName, "always");
                  }}
                  size="sm"
                  variant="outline"
                >
                  {t("approvalAlwaysAllow")}
                </Button>,
              ]
            : []
        }
      />
      <WriteFailureNotice failure={failure} message={t("grantFailed")} />
    </View>
  );
};

/**
 * What a call to a connected service sends is not always what the
 * conversation shows, so one that could not be read is read again before it
 * can be allowed.
 */
const ReadAgain = ({ onReadAgain }: Pick<ApprovalRowProps, "onReadAgain">) => {
  const t = useTranslations("chat");
  return (
    <View className="flex-row items-center gap-2">
      <Text variant="caption">{t("localRun.output.loadFailed")}</Text>
      <Button onPress={onReadAgain} size="sm" variant="ghost">
        {t("retry")}
      </Button>
    </View>
  );
};

/**
 * Keeps words typed into a card that closes without the turn taking them (it
 * stopped, or it was answered elsewhere): they wait in the thread's drafts.
 * Returns what to call as the answer goes out, which returns what to call if
 * the turn did not take it, also once the card is gone.
 */
const useKeepUnsentWords = (words: string) => {
  const { drafts } = useThreadDrafts();
  const keep = useLatestCallback((unsentWords: string) => {
    drafts.handBack(unsentWords);
  });
  const [unsent] = useState(() => createUnsentWords(keep));
  const close = useLatestCallback(() => {
    unsent.closed(words);
  });
  // Only on unmount: both are stable, so no re-render runs it.
  useExternalSyncEffect(() => {
    unsent.opened();
    return close;
  }, [close, unsent]);
  return () => unsent.sent(words);
};

const questionHint = (question: ChatLocalRunQuestion, ownWords: boolean) => {
  if (ownWords) {
    return "questionWriteFirst";
  }
  return question.allowsFreeText
    ? "questionChooseOrWrite"
    : "questionPickFirst";
};

/**
 * A coding agent's blocking question, as the web's card asks it: each
 * question with its options, the person's own words where the agent takes
 * them, and a secret typed hidden. Submit continues the agent's turn with
 * the answers; Dismiss stops it.
 */
export const QuestionCard = ({
  busy,
  onAnswer,
  pause,
}: {
  busy: boolean;
  onAnswer: AnswerPendingInput;
  pause: LocalRunQuestionPause;
}) => {
  const t = useTranslations("chat");
  const [drafts, setDrafts] = useState<
    Readonly<Record<string, LocalRunQuestionDraft>>
  >({});
  const { questions } = pause;
  const [unanswered, setUnanswered] = useState<string[]>([]);
  const answers = localRunAnswersOf(questions, drafts);
  const complete = canSubmitLocalRunAnswers(questions, drafts);
  const missingIds = questions
    .filter((q) => answers[q.id]?.length === 0)
    .map((q) => q.id);

  const firstMissing = questions.find((q) => unanswered.includes(q.id));
  const markSent = useKeepUnsentWords(unsentOwnWords(questions, drafts));
  // A message that answers the question takes the options picked here too.
  useExternalSyncEffect(
    () =>
      questionCardPicks.share(
        pause.interruptId,
        localRunPickedOptionsOf(questions, drafts),
      ),
    [drafts, pause.interruptId, questions],
  );
  const send = (response: Record<string, string[]> | null) => {
    onAnswer({ type: "question", answers: response }, markSent());
  };
  const draftOf = (question: ChatLocalRunQuestion): LocalRunQuestionDraft =>
    Object.hasOwn(drafts, question.id)
      ? (drafts[question.id] ?? EMPTY_LOCAL_RUN_QUESTION_DRAFT)
      : EMPTY_LOCAL_RUN_QUESTION_DRAFT;
  const update = (
    question: ChatLocalRunQuestion,
    next: (draft: LocalRunQuestionDraft) => LocalRunQuestionDraft,
  ) => {
    setDrafts((current) => ({
      ...current,
      [question.id]: next(
        Object.hasOwn(current, question.id)
          ? (current[question.id] ?? EMPTY_LOCAL_RUN_QUESTION_DRAFT)
          : EMPTY_LOCAL_RUN_QUESTION_DRAFT,
      ),
    }));
  };

  return (
    <View className="gap-4">
      {questions.map((question) => (
        <QuestionField
          busy={busy}
          draft={draftOf(question)}
          missing={unanswered.includes(question.id)}
          key={question.id}
          onChange={(transform) => {
            if (
              unanswered.includes(question.id) &&
              localRunAnswerOf(question, transform(draftOf(question))).length >
                0
            ) {
              setUnanswered((ids) => ids.filter((id) => id !== question.id));
            }
            update(question, transform);
          }}
          question={question}
        />
      ))}
      {questions.length > 1 && firstMissing ? (
        <Text variant="error">{firstMissing.prompt}</Text>
      ) : null}
      <DecisionBar
        footer
        cancel={
          <Button disabled={busy} onPress={() => send(null)} variant="ghost">
            {t("questionDismiss")}
          </Button>
        }
        main={
          <Button
            disabled={busy || (!complete && missingIds.length === 0)}
            loading={busy}
            onPress={() => {
              if (!complete) {
                setUnanswered(missingIds);
                const first = questions.find((q) => q.id === missingIds[0]);
                if (first) {
                  const hint = questionHint(
                    first,
                    answersInOwnWords(first, draftOf(first)),
                  );
                  AccessibilityInfo.announceForAccessibility(
                    `${first.prompt}\n${t(hint)}`,
                  );
                }
                return;
              }
              send(answers);
            }}
          >
            {t("questionContinue")}
          </Button>
        }
      />
    </View>
  );
};

const QuestionOption = ({
  busy,
  label,
  description,
  multiple,
  checked,
  onPress,
}: {
  busy: boolean;
  label: string;
  description?: string;
  multiple: boolean;
  checked: boolean;
  onPress: () => void;
}) => {
  const ui = useUiColors();
  const Icon = checked ? SquareCheckIcon : SquareIcon;
  return (
    <View className="border-border border-b">
      <Button
        size="row"
        variant="ghost"
        className="min-h-12 px-0 py-2"
        disabled={busy}
        accessibilityLabel={description ? `${label}\n${description}` : label}
        accessibilityRole={multiple ? "checkbox" : "radio"}
        accessibilityState={{ checked }}
        onPress={onPress}
      >
        <View className="flex-1 flex-row items-center gap-3">
          {multiple ? (
            <Icon
              color={checked ? ui.foreground : ui.mutedForeground}
              size={19}
            />
          ) : (
            <View
              className="items-center justify-center rounded-full border"
              style={{
                width: 20,
                height: 20,
                borderColor: checked ? ui.foreground : ui.mutedForeground,
              }}
            >
              {checked ? (
                <View
                  className="bg-foreground rounded-full"
                  style={{ width: 10, height: 10 }}
                />
              ) : null}
            </View>
          )}
          <View className="flex-1 items-start gap-1">
            <Text variant="rowTitle">{label}</Text>
            {description ? <Text variant="caption">{description}</Text> : null}
          </View>
        </View>
      </Button>
    </View>
  );
};

/** One question: its options to pick, or a field for the person's own words. */
const QuestionField = ({
  busy,
  missing,
  draft,
  onChange,
  question,
}: {
  busy: boolean;
  missing: boolean;
  draft: LocalRunQuestionDraft;
  onChange: (
    next: (draft: LocalRunQuestionDraft) => LocalRunQuestionDraft,
  ) => void;
  question: ChatLocalRunQuestion;
}) => {
  const t = useTranslations("chat");
  const textAlign = useTextStart();
  const ownWords = answersInOwnWords(question, draft);
  return (
    <View className="gap-2">
      {question.header === "" ? null : (
        <Text variant="caption" className="self-start">
          {question.header}
        </Text>
      )}
      <Text
        variant="label"
        accessibilityRole="header"
        className="text-xl"
        style={{ textAlign }}
      >
        {question.prompt}
      </Text>
      {question.multiSelect && question.options.length > 0 && !ownWords ? (
        <Text variant="caption">{t("questionChooseSeveral")}</Text>
      ) : null}
      {question.options.length > 0 ? (
        <View>
          {question.options.map((option) => (
            <QuestionOption
              key={option.label}
              busy={busy}
              checked={!ownWords && draft.picked.includes(option.label)}
              multiple={question.multiSelect}
              label={option.label}
              description={option.description}
              onPress={() =>
                onChange((current) =>
                  toggleLocalRunOption(
                    question,
                    { ...current, ownWords: false },
                    option.label,
                  ),
                )
              }
            />
          ))}
          {question.allowsFreeText ? (
            <QuestionOption
              busy={busy}
              checked={ownWords}
              multiple={false}
              label={t("questionMyAnswer")}
              onPress={() =>
                onChange((current) => ({
                  ...current,
                  ownWords: true,
                  picked: [],
                }))
              }
            />
          ) : null}
        </View>
      ) : null}
      {ownWords ? (
        <Input
          accessibilityLabel={question.prompt}
          autoComplete="off"
          disabled={busy}
          onChangeText={(text) => {
            onChange((current) => ({ ...current, text }));
          }}
          placeholder={
            question.secret
              ? t("questionSecretPlaceholder")
              : t("questionPlaceholder")
          }
          secureTextEntry={question.secret}
          size="sm"
          value={draft.text}
        />
      ) : null}
      {missing ? (
        <Text accessibilityRole="alert" variant="error">
          {t(questionHint(question, ownWords))}
        </Text>
      ) : null}
    </View>
  );
};
